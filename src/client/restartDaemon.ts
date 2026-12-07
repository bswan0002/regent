/**
 * `regent daemon restart` (#210): a planned stop, then a start of this CLI's build. It checks
 * this build against the state database and announces what it does to each Thread first. It
 * refuses to end an attach: a Codex TUI shares the headless process the stop ends, and an attach
 * not yet running never starts, while recovery keeps a running Claude or pi TUI attached.
 * After t3code's "Update everything" and `servicePreflight.ts`, at main fc5ddf3d: the `.repos`
 * pin, 73c1866, predates both. t3code has no attached TUI.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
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
import { qualifiedName } from "../threads/vocabulary.ts";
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

/** The new daemon does not list every delivering Message, so a stuck one could go unseen. */
class StuckCheckUnsupported extends Schema.TaggedError<StuckCheckUnsupported>()(
  "StuckCheckUnsupported",
  {},
) {
  override get message(): string {
    return "the daemon runs a build older than this CLI, which does not list every Message still delivering";
  }
}

/** A running daemon. */
type DaemonIdentity = Versions & { readonly pid: number };

/** What a restart does to the running daemon's Threads, each as `project:name`. */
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
      /** Attached Threads the new daemon left a delivery stuck on (#553, #555). */
      readonly stuck: ReadonlyArray<StuckDelivery>;
      /** Why the new daemon's attached deliveries could not be checked, when they could not. */
      readonly stuckCheckFailed?: string;
    };

/**
 * A Message still `delivering` to an attached Thread that nothing can settle (#553): its TUI's
 * adapter is not connected, or no turn runs to read it. It holds every Message behind it.
 */
export interface StuckDelivery {
  /** The Thread, as `project:name`. */
  readonly thread: string;
  readonly message: string;
  /** Why nothing settles it. */
  readonly reason: "no-adapter" | "no-turn";
}

/** What `stuckDeliveries` reads of a Thread. */
interface AttachedState {
  readonly project: string;
  readonly name: string;
  readonly mode: ThreadDetail["mode"];
  /** Newest first: an open turn is the newest. Not `turnState`, which an unread delivery alone makes `working`. */
  readonly recentTurns: ReadonlyArray<Pick<ThreadDetail["recentTurns"][number], "status">>;
  readonly attach: { readonly adapter: boolean } | null;
  /** Every Message still delivering (#586), which `recentMessages` can leave out. */
  readonly deliveringIds: ReadonlyArray<string>;
}

/**
 * The deliveries nothing can settle, as `StuckDelivery` describes. One taken into a running turn
 * with the adapter connected is in flight: it settles when the turn ends.
 */
export const stuckDeliveries = (
  threads: ReadonlyArray<AttachedState>,
): ReadonlyArray<StuckDelivery> =>
  threads.flatMap((thread) => {
    if (thread.mode !== "attached") return [];
    const reason =
      thread.attach?.adapter !== true
        ? ("no-adapter" as const)
        : thread.recentTurns[0]?.status === "open"
          ? undefined
          : ("no-turn" as const);
    if (reason === undefined) return [];
    return thread.deliveringIds.map((message) => ({
      thread: qualifiedName(thread),
      message,
      reason,
    }));
  });

/** One line per stuck delivery, and what frees it, for a person. */
export const describeStuck = (stuck: ReadonlyArray<StuckDelivery>): ReadonlyArray<string> =>
  stuck.length === 0
    ? []
    : [
        ...stuck.map(
          ({ thread, message, reason }) =>
            `stuck: ${thread}: Message ${message} is still delivering, ${reason === "no-adapter" ? "but the TUI's adapter has not reconnected" : "with no turn running to read it"}, and holds the Messages behind it.`,
        ),
        "Run `regent daemon restart` again, which frees a stuck delivery (#553).",
      ];

/**
 * How long the new daemon has to settle the deliveries its adapters reconnect to, before a
 * restart reports one stuck: a reconnecting TUI reads a pushed Message within seconds.
 */
export const STUCK_GRACE = Duration.seconds(30);
const STUCK_POLL = Duration.seconds(1);

const identity = ({ pid, protocol, build }: DaemonIdentity): DaemonIdentity => ({
  pid,
  protocol,
  build,
});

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
          reason: `it runs a newer version (protocol ${daemon.protocol}, build ${describeBuild(daemon.build)}) than this CLI (protocol ${client.protocol}, build ${describeBuild(client.build)}). Run \`regent daemon restart\` from the checkout or install that runs it, or add --downgrade to move it to this CLI's version`,
        }),
      )
    : Effect.void;

/** The plan for a daemon this CLI can talk to, or a refusal naming the attaches it would end. */
const planFor = Effect.fn("restartDaemon.planFor")(function* (daemon: DaemonClient.DaemonClient) {
  // A settled Thread may be attached too (#511). The Daemon being replaced may be an older build
  // whose fleet leaves settled Threads out unless asked (#689), so this still asks.
  const list = yield* daemon.query(ThreadList, { all: true, settled: true });
  const ending: Array<string> = [];
  const attached: Array<string> = [];
  for (const thread of list.threads) {
    if (thread.mode !== "attached") continue;
    const detail = yield* daemon.query(ThreadShow, { ref: thread.id });
    const ends = detail.attach === null ? undefined : attachEnds(detail.attach);
    if (ends === undefined) attached.push(qualifiedName(thread));
    else ending.push(`${qualifiedName(thread)} (${ends})`);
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
    continued: headless.filter((thread) => thread.turnState === "working").map(qualifiedName),
    approvals: headless
      .filter((thread) => thread.turnState === "blocked-on-approval")
      .map(qualifiedName),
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

/** The attached Threads' deliveries that nothing can settle now. */
const stuckNow = Effect.fn("restartDaemon.stuckNow")(function* (daemon: DaemonClient.DaemonClient) {
  // Asks for settled Threads, as `planFor` does, of a Daemon that may be older.
  const list = yield* daemon.query(ThreadList, { all: true, settled: true });
  const attached = yield* Effect.forEach(
    list.threads.filter((thread) => thread.mode === "attached"),
    (thread) => daemon.query(ThreadShow, { ref: thread.id }),
  );
  const read: Array<AttachedState> = [];
  for (const detail of attached) {
    // A daemon older than #586, as one that won the start may be, shows only recent Messages.
    if (detail.deliveringIds === undefined) return yield* new StuckCheckUnsupported();
    read.push({ ...detail, deliveringIds: detail.deliveringIds });
  }
  return stuckDeliveries(read);
});

/**
 * Waits up to `grace` for the new daemon's attached deliveries to settle, and returns those that
 * did not, or why it could not read them.
 */
const awaitAttachedDeliveries = Effect.fn("restartDaemon.awaitAttachedDeliveries")(function* (
  daemon: DaemonClient.DaemonClient,
  grace: Duration.Duration,
) {
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(grace);
  for (;;) {
    const read = yield* Effect.result(stuckNow(daemon));
    const settled = read._tag === "Success" && read.success.length === 0;
    if (settled || (yield* Clock.currentTimeMillis) >= deadline) {
      return read._tag === "Success"
        ? { stuck: read.success }
        : { stuck: [], stuckCheckFailed: read.failure.message };
    }
    yield* Effect.sleep(STUCK_POLL);
  }
});

export interface RestartSettings {
  readonly launcher?: DaemonLauncher;
  /** How long attached deliveries get to settle on the new daemon (`STUCK_GRACE`). */
  readonly grace?: Duration.Duration;
  /**
   * Move a daemon that runs a newer build or protocol to this CLI's, as to roll back an upgrade
   * (#555). The database check still refuses a database this build cannot run on.
   */
  readonly downgrade?: boolean;
}

/**
 * Restarts the daemon onto this CLI's build. `announce` hears the plan once the checks pass,
 * before the stop.
 */
export const restartDaemon = Effect.fn("restartDaemon")(function* (
  paths: StatePaths,
  options: Connection.ConnectOptions,
  announce: (plan: RestartPlan) => Effect.Effect<void>,
  settings: RestartSettings = {},
) {
  const { launcher = processLauncher, grace = STUCK_GRACE, downgrade = false } = settings;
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
    if (!downgrade) yield* refuseNewer(running.success.welcome, client);
    plan = yield* planFor(DaemonClient.make(running.success));
  } else {
    const failure = running.failure;
    if (
      failure._tag === "HandshakeRejected" &&
      failure.error.code === "protocol_mismatch" &&
      failure.daemon !== undefined
    ) {
      if (!downgrade) yield* refuseNewer(failure.daemon, client);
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
  const daemon = yield* connectOrStart(paths, { ...options, ...client }, launcher);
  const to = identity(daemon.welcome);
  if (plan === undefined) return { _tag: "Started", to } satisfies RestartOutcome;
  const deliveries =
    plan.attached.length === 0 ? { stuck: [] } : yield* awaitAttachedDeliveries(daemon, grace);
  return { _tag: "Restarted", plan, to, unsettled, ...deliveries } satisfies RestartOutcome;
});
