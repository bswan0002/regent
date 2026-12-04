/**
 * `regent daemon restart` (#210): a planned stop, then a start of this CLI's build. It checks
 * this build against the state database and announces what it does to each Thread first. It
 * refuses to end an attach: a Codex TUI shares the headless process the stop ends, and an attach
 * not yet running never starts, while recovery keeps a running Claude or pi TUI attached.
 * After t3code's "Update everything" and `servicePreflight.ts`, at main fc5ddf3d: the `.repos`
 * pin, 73c1866, predates both. t3code has no attached TUI.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { describeBuild, orderBuilds } from "../buildIdentity.ts";
import * as Database from "../daemon/Database.ts";
import * as RuntimeRecord from "../daemon/RuntimeRecord.ts";
import type { StatePaths } from "../paths.ts";
import { currentVersions, type DaemonActivity, type Versions } from "../protocol.ts";
import { type ThreadDetail, ThreadList, ThreadShow } from "../threads/operations.ts";
import * as Connection from "./Connection.ts";
import * as DaemonClient from "./DaemonClient.ts";
import { connectOrStart, type DaemonLauncher, processLauncher } from "./ensureDaemon.ts";

/** `regent daemon restart` left the running daemon as it was, for `reason`. */
export class DaemonRestartRefused extends Schema.TaggedError<DaemonRestartRefused>()(
  "DaemonRestartRefused",
  { reason: Schema.String },
) {
  override get message(): string {
    return `Regent did not restart the daemon, which keeps running: ${this.reason}.`;
  }
}

/** A running daemon. */
type DaemonIdentity = Versions & { readonly pid: number };

/** What a restart does to the running daemon's Threads, each as `project/name`. */
export interface RestartPlan {
  /** The pid is unknown for a daemon on another protocol that has no runtime record. */
  readonly daemon: Versions & { readonly pid: number | undefined };
  /** Threads with a headless turn the stop cuts, which the new daemon continues free. */
  readonly turns: number;
  /** Those Threads, when this CLI can ask the daemon for them. */
  readonly continued: ReadonlyArray<string>;
  /** Their approvals expire, so they are not continued. */
  readonly approvals: ReadonlyArray<string>;
  readonly attached: ReadonlyArray<string>;
  /** How many Threads' harness background work the stop ends. */
  readonly background: number;
}

export type RestartOutcome =
  /** No daemon ran, so this only started one. */
  | { readonly _tag: "Started"; readonly to: DaemonIdentity }
  | {
      readonly _tag: "Restarted";
      readonly plan: RestartPlan;
      readonly to: DaemonIdentity;
      /** Threads whose sent deliveries did not settle before the old daemon stopped (#384). */
      readonly unsettled: ReadonlyArray<string>;
    };

const identity = ({ pid, protocol, build }: DaemonIdentity): DaemonIdentity => ({
  pid,
  protocol,
  build,
});

const label = (thread: { readonly project: string; readonly name: string }) =>
  `${thread.project}/${thread.name}`;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Why an attach would end, or undefined if its TUI survives a restart. */
const attachEnds = (attach: NonNullable<ThreadDetail["attach"]>) => {
  if (attach.shared) return "its Codex TUI shares the headless process, which a restart stops";
  if (attach.status !== "running")
    return `its attach is still ${attach.status === "handoff" ? "handing off" : "opening"}`;
  return undefined;
};

/**
 * A daemon newer than this CLI stays: restarting would move it to an older build, as
 * `connectOrStart` never does.
 */
const refuseNewer = (daemon: Versions, client: Versions) =>
  daemon.protocol > client.protocol || orderBuilds(daemon.build, client.build) === "newer"
    ? Effect.fail(
        new DaemonRestartRefused({
          reason: `it runs a newer version (protocol ${daemon.protocol}, build ${describeBuild(daemon.build)}) than this CLI (protocol ${client.protocol}, build ${describeBuild(client.build)}). Run \`regent daemon restart\` from the checkout or install that runs it`,
        }),
      )
    : Effect.void;

/** The plan for a daemon this CLI can talk to, or a refusal naming the attaches it would end. */
const planFor = Effect.fn("restartDaemon.planFor")(function* (daemon: DaemonClient.DaemonClient) {
  // A settled Thread may be attached too (#511).
  const list = yield* daemon.query(ThreadList, { all: true, settled: true });
  const ending: Array<string> = [];
  const attached: Array<string> = [];
  for (const thread of list.threads) {
    if (thread.mode !== "attached") continue;
    const detail = yield* daemon.query(ThreadShow, { ref: thread.id });
    const ends = detail.attach === null ? undefined : attachEnds(detail.attach);
    if (ends === undefined) attached.push(label(thread));
    else ending.push(`${label(thread)} (${ends})`);
  }
  if (ending.length > 0) {
    return yield* new DaemonRestartRefused({
      reason: `it would end the attach of ${ending.join(", ")}. Detach ${ending.length === 1 ? "it" : "them"} with \`regent detach\`, then retry`,
    });
  }
  const headless = list.threads.filter((thread) => thread.mode === "headless");
  const { welcome } = daemon;
  return {
    daemon: identity(welcome),
    turns: welcome.activity?.turns ?? 0,
    continued: headless.filter((thread) => thread.turnState === "working").map(label),
    approvals: headless.filter((thread) => thread.turnState === "blocked-on-approval").map(label),
    attached,
    background: welcome.activity?.background ?? 0,
  } satisfies RestartPlan;
});

/** The plan for a daemon on another protocol, from what its handshake refusal reports. */
const planAcrossProtocols = (
  paths: StatePaths,
  daemon: Versions & { readonly activity?: DaemonActivity },
): Effect.Effect<RestartPlan, DaemonRestartRefused> => {
  const { activity } = daemon;
  if (activity === undefined || activity.attached > 0) {
    return Effect.fail(
      new DaemonRestartRefused({
        reason:
          activity === undefined
            ? `it runs protocol ${daemon.protocol} and does not report whether a Thread is attached`
            : `it runs protocol ${daemon.protocol}, so this CLI cannot ask which of its ${plural(activity.attached, "attached Thread", "attached Threads")} a restart would detach. Detach them with that build's \`regent detach\`, or run \`regent daemon stop\` to stop it anyway, then retry`,
      }),
    );
  }
  return Effect.succeed({
    // A refusal does not carry the pid; the daemon publishes it once ready.
    daemon: {
      pid: RuntimeRecord.read(paths.runtime)?.pid,
      protocol: daemon.protocol,
      build: daemon.build,
    },
    turns: activity.turns,
    continued: [],
    approvals: [],
    attached: [],
    background: activity.background,
  });
};

const preflight = (paths: StatePaths) =>
  Database.preflight(
    paths.database,
    `${paths.stateDir}/preflight-${SecureRandom.uuidV4Unsafe()}.sqlite`,
  ).pipe(
    Effect.mapError(
      (error) =>
        new DaemonRestartRefused({
          reason: `this build cannot run on the state database: ${error.message}`,
        }),
    ),
  );

/**
 * Restarts the daemon onto this CLI's build. `announce` hears the plan once the checks pass,
 * before the stop.
 */
export const restartDaemon = Effect.fn("restartDaemon")(function* (
  paths: StatePaths,
  options: Connection.ConnectOptions,
  announce: (plan: RestartPlan) => Effect.Effect<void>,
  launcher: DaemonLauncher = processLauncher,
) {
  const client: Versions = {
    protocol: options.protocol ?? currentVersions.protocol,
    build: options.build ?? currentVersions.build,
  };
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const running = yield* Effect.result(
    Connection.connect(paths.socket, options).pipe(Scope.provide(scope)),
  );
  let plan: RestartPlan | undefined;
  let unsettled: ReadonlyArray<string> = [];
  if (running._tag === "Success") {
    yield* refuseNewer(running.success.welcome, client);
    plan = yield* planFor(DaemonClient.make(running.success));
  } else {
    const failure = running.failure;
    if (
      failure._tag === "HandshakeRejected" &&
      failure.error.code === "protocol_mismatch" &&
      failure.daemon !== undefined
    ) {
      yield* refuseNewer(failure.daemon, client);
      plan = yield* planAcrossProtocols(paths, failure.daemon);
    } else if (failure._tag !== "DaemonUnreachable") {
      return yield* failure;
    }
  }
  yield* Scope.close(scope, Exit.void);
  yield* preflight(paths);
  if (plan !== undefined) {
    yield* announce(plan);
    const stopped = yield* launcher
      .stop(paths, options)
      .pipe(
        Effect.mapError(
          (error) => new DaemonRestartRefused({ reason: `stopping it failed: ${error.message}` }),
        ),
      );
    if (stopped._tag === "Stopped") unsettled = stopped.unsettled;
  }
  const to = identity((yield* connectOrStart(paths, { ...options, ...client }, launcher)).welcome);
  return plan === undefined
    ? ({ _tag: "Started", to } satisfies RestartOutcome)
    : ({ _tag: "Restarted", plan, to, unsettled } satisfies RestartOutcome);
});
