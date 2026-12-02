/**
 * `regent daemon restart` (#210): a planned stop of the running Daemon, then a start of this
 * CLI's build, for moving a busy Daemon onto a new build after a `git pull`.
 *
 * Before it stops anything it checks that this build can run on the state database, and says
 * what the restart does to each Thread:
 * - A Headless turn in progress is cut, and continued free by the new Daemon, as after
 *   `regent daemon stop` (#13).
 * - A Thread waiting on an Approval is not continued: the Approval expires (amendment 9 of #1).
 * - A Claude or pi TUI stays Attached: recovery keeps a running TUI's Lease, and its Adapter and
 *   wrapper reconnect to the new Daemon.
 * - A Codex TUI shares the Headless process, which the stop ends, and an Attach still handing
 *   off or opening never starts. Either ends the Attach, so `restart` refuses and names them.
 * A Daemon on another protocol cannot be asked about its Threads: it restarts only when its
 * handshake reports nothing Attached.
 *
 * After t3code's "Update everything" (latest main fc5ddf3d,
 * `apps/web/src/components/sidebar/updateEverything.logic.ts`), which counts the threads it will
 * stop and continue before it restarts, and `apps/server/src/cloud/servicePreflight.ts`, which
 * runs the new build against the database first and leaves the old server running if it fails.
 * t3code has no Attached TUI. A small window remains between the check and the stop, in which a
 * Thread can start a turn or an Attach.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Database from "../daemon/Database.ts";
import * as RuntimeRecord from "../daemon/RuntimeRecord.ts";
import type { StatePaths } from "../paths.ts";
import { currentVersions, type DaemonActivity, type Versions } from "../protocol.ts";
import { type ThreadDetail, ThreadList, ThreadShow } from "../threads/operations.ts";
import * as Connection from "./Connection.ts";
import * as DaemonClient from "./DaemonClient.ts";
import { connectOrStart, type DaemonLauncher, processLauncher } from "./ensureDaemon.ts";

/** `regent daemon restart` left the running Daemon as it was, for `reason`. */
export class DaemonRestartRefused extends Schema.TaggedError<DaemonRestartRefused>()(
  "DaemonRestartRefused",
  { reason: Schema.String },
) {
  override get message(): string {
    return `regent did not restart the Daemon, which keeps running: ${this.reason}.`;
  }
}

/** What a restart does to the running Daemon's Threads, each as `project/name`. */
export interface RestartPlan {
  /** Its pid is unknown only for a Daemon on another protocol that has no runtime record. */
  readonly daemon: Versions & { readonly pid: number | undefined };
  /** Headless turns the stop cuts, which the new Daemon continues. */
  readonly continued: ReadonlyArray<string>;
  /** Threads waiting on an Approval, which expires; they are not continued. */
  readonly approvals: ReadonlyArray<string>;
  /** Threads whose TUI stays Attached. */
  readonly attached: ReadonlyArray<string>;
  /** Threads whose Harness background work the stop ends. */
  readonly background: number;
}

export type RestartOutcome =
  /** No Daemon ran, so this only started one. */
  | { readonly _tag: "Started"; readonly to: Versions & { readonly pid: number } }
  | {
      readonly _tag: "Restarted";
      readonly plan: RestartPlan;
      readonly to: Versions & { readonly pid: number };
    };

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Why an Attach would end, or undefined if its TUI survives a restart. */
const attachEnds = (attach: NonNullable<ThreadDetail["attach"]>) => {
  if (attach.shared) return "its Codex TUI shares the Headless process, which a restart stops";
  if (attach.status !== "running")
    return `its Attach is still ${attach.status === "handoff" ? "handing off" : "opening"}`;
  return undefined;
};

/** The plan for a Daemon this CLI can talk to, or a refusal naming the Attaches it would end. */
const planFor = Effect.fn("restartDaemon.planFor")(function* (daemon: DaemonClient.DaemonClient) {
  const list = yield* daemon.query(ThreadList, { all: true });
  const ending: Array<string> = [];
  const attached: Array<string> = [];
  for (const thread of list.threads) {
    if (thread.mode !== "attached") continue;
    const label = `${thread.project}/${thread.name}`;
    const detail = yield* daemon.query(ThreadShow, { ref: thread.id });
    const ends = detail.attach === null ? undefined : attachEnds(detail.attach);
    if (ends === undefined) attached.push(label);
    else ending.push(`${label} (${ends})`);
  }
  if (ending.length > 0) {
    return yield* new DaemonRestartRefused({
      reason: `it would end the Attach of ${ending.join(", ")}. Detach ${ending.length === 1 ? "it" : "them"} with \`regent detach\`, then retry`,
    });
  }
  const headless = list.threads.filter((thread) => thread.mode === "headless");
  const { welcome } = daemon;
  return {
    daemon: { pid: welcome.pid, protocol: welcome.protocol, build: welcome.build },
    continued: headless
      .filter((thread) => thread.turnState === "working")
      .map((thread) => `${thread.project}/${thread.name}`),
    approvals: headless
      .filter((thread) => thread.turnState === "blocked-on-approval")
      .map((thread) => `${thread.project}/${thread.name}`),
    attached,
    background: welcome.activity?.background ?? 0,
  } satisfies RestartPlan;
});

/** The plan for a Daemon on another protocol, from what its handshake refusal reports. */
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
            ? `it runs protocol ${daemon.protocol} and does not report whether a Thread is Attached`
            : `it runs protocol ${daemon.protocol}, so this CLI cannot ask which of its ${plural(activity.attached, "Attached Thread", "Attached Threads")} a restart would Detach. Detach them with that build's \`regent detach\`, or run \`regent daemon stop\` to stop it anyway, then retry`,
      }),
    );
  }
  return Effect.succeed({
    // A refusal does not carry the pid; the Daemon publishes it once ready.
    daemon: {
      pid: RuntimeRecord.read(paths.runtime)?.pid,
      protocol: daemon.protocol,
      build: daemon.build,
    },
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
 * Restarts the Daemon onto this CLI's build. `announce` hears the plan once the checks pass,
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
  if (running._tag === "Success") {
    plan = yield* planFor(DaemonClient.make(running.success));
  } else {
    const failure = running.failure;
    if (
      failure._tag === "HandshakeRejected" &&
      failure.error.code === "protocol_mismatch" &&
      failure.daemon !== undefined
    ) {
      plan = yield* planAcrossProtocols(paths, failure.daemon);
    } else if (failure._tag !== "DaemonUnreachable") {
      return yield* failure;
    }
  }
  yield* Scope.close(scope, Exit.void);
  yield* preflight(paths);
  if (plan !== undefined) {
    yield* announce(plan);
    yield* launcher
      .stop(paths, options)
      .pipe(
        Effect.mapError(
          (error) => new DaemonRestartRefused({ reason: `stopping it failed: ${error.message}` }),
        ),
      );
  }
  const started = yield* connectOrStart(paths, { ...options, ...client }, launcher);
  const to = {
    pid: started.welcome.pid,
    protocol: started.welcome.protocol,
    build: started.welcome.build,
  };
  return plan === undefined
    ? ({ _tag: "Started", to } satisfies RestartOutcome)
    : ({ _tag: "Restarted", plan, to } satisfies RestartOutcome);
});
