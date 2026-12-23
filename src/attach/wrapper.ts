/**
 * The attached-run wrapper (#1, "attach / detach and the attached-run wrapper"), which is
 * `regent attach <thread> --here` (ADR-0013): what a layout runs in the Rex block, and what the user
 * can type in any terminal.
 *
 * `claimHere` asks for the attach with `here`, which claims the attach a layout started for the
 * Thread or starts its own, waits until the headless process has handed it off, and reports
 * `attach.wrapper-ready` with a token it made, getting the TUI's command line back. The layout
 * runs as soon as the attach is decided (#501), or once the Thread's workspace is made (#581), so in a terminal the wait shows what it waits for
 * (`waitingPane.ts`): Ctrl-C there stops the headless turn now (`attach.hurry`), and closing the
 * pane calls the attach off (`attach.cancel`). `runTui`
 * then starts the TUI as its child with regent's launch env, reports the TUI's pid, waits, and
 * reports its exit, which detaches the Thread. The lease thus holds a real pid, and the exit is
 * reported even when the Rex block is closed: the wrapper ignores the SIGHUP that closing it
 * sends, outlives the TUI, and only then exits.
 *
 * The child waits at a gate until the daemon has recorded its pid, and only then execs the TUI,
 * which keeps the pid (#737). A wrapper killed before that, even by SIGKILL, closes the gate's
 * pipe as it dies, and the child exits without running the TUI: no TUI runs with the Thread's
 * token that regent does not watch, and regent kills nothing by a reported pid (#524).
 *
 * While the TUI runs, the wrapper listens on `attach.instructions`, again after a daemon
 * restart, for `regent detach`'s close (#177): it hangs up the TUI, as closing the Rex block
 * would, and its exit report runs the usual detach. An attach that is over while its TUI runs,
 * such as a Codex attach whose app-server a daemon crash took (#737), closes the TUI the same way.
 *
 * The exit report is retried, starting the daemon if it is gone, so a TUI that outlives a daemon
 * restart still detaches. t3code has no counterpart (ADR-0003); its provider processes are the
 * server's own children.
 *
 * Deviation from #156 ("the launch token reaches it over the socket"): the wrapper makes the
 * token and sends it in its first report, so the daemon keeps only its hash and no stored
 * command result holds it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The wrapper runs the TUI as a child with an inherited terminal, which only node:child_process gives, and finds its command first.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { ConnectionLost, DaemonUnreachable, HandshakeRejected } from "../client/Connection.ts";
import * as DaemonClient from "../client/DaemonClient.ts";
import {
  connectOrStart,
  type DaemonRestartBlocked,
  type DaemonStartFailed,
} from "../client/ensureDaemon.ts";
import * as Verbs from "../client/Verbs.ts";
import { tuiPaneEnv } from "../env.ts";
import { launchEnv } from "../headless/launchEnv.ts";
import { newToken } from "../headless/launchToken.ts";
import { ThreadPeek } from "../headless/operations.ts";
import { processStart } from "../headless/processIdentity.ts";
import type { SocketPathTooLong, StatePaths } from "../paths.ts";
import {
  AttachCancel,
  AttachClaimable,
  AttachExited,
  AttachHurry,
  AttachInstructions,
  AttachLaunchEnv,
  type AttachResult,
  AttachStarted,
  AttachWrapperReady,
  ThreadAttach,
  type WrapperLaunch,
} from "./operations.ts";
import { followPeek, makeWaitingPane, type WaitingPane } from "./waitingPane.ts";

/** Tries to report the TUI's start, and its exit, this many times, a second apart and more. */
const REPORT_ATTEMPTS = 10;

/**
 * What the TUI's child runs first (`sh -c GATE command args…`): it waits on fd 3 for `go`, then
 * execs the TUI in its place, keeping its pid and start time. EOF, from a wrapper that gave up or
 * died, exits instead.
 */
/** How a TUI's process exits when it was let go at the gate without running the TUI. */
export const GATE_ABANDONED = 125;

const GATE = `IFS= read -r go <&3 && [ "$go" = go ] || exit ${GATE_ABANDONED}; exec "$0" "$@" 3<&-`;

/**
 * Whether `command` runs: a path that is executable, or a name found so on `PATH`. The gate's
 * shell would fail only at exec, after the daemon recorded a TUI that never opened.
 */
const runnable = (command: string, path: string | undefined): boolean => {
  const executable = (file: string) => {
    try {
      NodeFS.accessSync(file, NodeFS.constants.X_OK);
      return NodeFS.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (command.includes("/")) return executable(command);
  return (path ?? "")
    .split(":")
    .some((dir) => dir !== "" && executable(NodePath.join(dir, command)));
};

/** How long a TUI told to close has after the hangup before it is killed. */
const CLOSE_GRACE = Duration.seconds(10);

/** How long the wrapper waits to listen again for instructions when the daemon is gone. */
const LISTEN_RETRY = Duration.seconds(1);

class WrapperFailed extends Schema.TaggedError<WrapperFailed>()("WrapperFailed", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface TuiExit {
  readonly code: number | null;
  readonly signal: string | null;
}

/** The attach this wrapper took, with the token that proves it. */
export interface Claimed {
  readonly _tag: "Claimed";
  readonly threadId: string;
  readonly attachId: string;
  readonly token: string;
  readonly launch: WrapperLaunch;
  /** The Thread's launch environment, and the names its role sets, from the daemon (`AttachLaunchEnv`). */
  readonly env: typeof AttachLaunchEnv.result.Type;
  readonly attach: AttachResult;
}

/** The Thread is already attached elsewhere: its block was focused, when regent knows it. */
export interface Elsewhere {
  readonly _tag: "Elsewhere";
  readonly attach: AttachResult;
}

/** The pane closed, or the wrapper was told to stop, before the TUI started (#501). */
export interface CalledOff {
  readonly _tag: "CalledOff";
  readonly attach: AttachResult;
  /** The terminal hung up, so there is no one to tell. */
  readonly hungUp: boolean;
}

export interface ClaimOptions {
  /** The Rex block the attach was asked from (`--rex-block`, else `REX_BLOCK`). */
  readonly origin?: string | undefined;
  /** The Rex block this process runs in (`REX_BLOCK`), so a later attach can focus it. */
  readonly block?: string | undefined;
}

/**
 * Asks for the attach `--here`: it claims the Thread's pending attach, or starts its own. It goes
 * on Verbs as the user, since `--here` is refused in any other shell (`cli/threads.ts`).
 */
const askHere = (daemon: DaemonClient.DaemonClient, threadId: string, origin: string | undefined) =>
  Verbs.make({ kind: "human" }, () => Effect.succeed(daemon))
    .command(
      ThreadAttach,
      { here: true, ...(origin === undefined ? {} : { origin }) },
      { to: { threadId } },
    )
    .pipe(Effect.map(({ result }) => result));

/** Waits until the attach is ready for its TUI: the headless process has handed it off. */
const awaitClaimable = (daemon: DaemonClient.DaemonClient, threadId: string, attachId: string) =>
  daemon.subscribe(AttachClaimable, { threadId, attachId }).pipe(
    Stream.runHead,
    Effect.flatMap((settled) =>
      settled._tag === "None"
        ? Effect.fail(new WrapperFailed({ detail: "The daemon ended attach.claimable early." }))
        : settled.value.state === "ended"
          ? Effect.fail(
              new WrapperFailed({
                detail: `The attach ended before its TUI started: ${settled.value.detail}.`,
              }),
            )
          : Effect.void,
    ),
  );

/** A signal the waiting pane answers: Ctrl-C hurries the handoff; a hangup or SIGTERM calls it off. */
type PaneSignal = "hurry" | "hang-up" | "terminate";

/** Until the scope closes, the pane's signals go to `signals` instead of ending the process. */
const takeSignals = (signals: Queue.Queue<PaneSignal>, pane: WaitingPane) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listeners = {
        SIGINT: () => Queue.offerUnsafe(signals, "hurry"),
        SIGHUP: () => {
          pane.hangUp();
          Queue.offerUnsafe(signals, "hang-up");
        },
        SIGTERM: () => Queue.offerUnsafe(signals, "terminate"),
      } as const;
      for (const [name, listener] of Object.entries(listeners)) process.on(name, listener);
      return listeners;
    }),
    (listeners) =>
      Effect.sync(() => {
        for (const [name, listener] of Object.entries(listeners)) {
          process.removeListener(name, listener);
        }
      }),
  );

/**
 * Waits for the handoff in this terminal (#501), showing what it waits for and answering the
 * pane's signals: Ctrl-C asks for the headless turn to stop now, and the wait goes on; a hangup
 * (the pane closed) or SIGTERM calls the attach off. `CalledOff` then; void once it is claimable.
 */
const waitInPane = Effect.fn("wrapper.waitInPane")(function* (
  daemon: DaemonClient.DaemonClient,
  threadId: string,
  attach: AttachResult,
) {
  const attachId = attach.attachId!;
  const pane = makeWaitingPane(
    {
      write: (text) => {
        process.stderr.write(text);
      },
      isTTY: process.stderr.isTTY === true,
      columns: () => process.stderr.columns,
    },
    attach.thread,
    yield* Clock.currentTimeMillis,
  );
  yield* Effect.addFinalizer(() => Effect.sync(pane.close));
  const signals = yield* Queue.unbounded<PaneSignal>();
  yield* takeSignals(signals, pane);
  const withNow = <A>(change: (now: number) => A) => Effect.map(Clock.currentTimeMillis, change);
  // What the Thread is doing: best effort, as a daemon without the running tool shows less.
  yield* daemon.subscribe(ThreadPeek, { threadId }).pipe(
    Stream.runForEach((event) =>
      withNow((now) => pane.update((wait) => followPeek(wait, event, now), now)),
    ),
    Effect.ignore,
    Effect.interruptible,
    Effect.forkScoped,
  );
  yield* withNow(pane.render).pipe(
    Effect.delay(Duration.seconds(1)),
    Effect.forever,
    Effect.interruptible,
    Effect.forkScoped,
  );
  const answer = Effect.gen(function* () {
    while (true) {
      const signal = yield* Queue.take(signals);
      if (signal === "hurry") {
        yield* withNow((now) => pane.update((wait) => ({ ...wait, hurried: wait.working }), now));
        yield* daemon.dispatch(AttachHurry, { attachId }, { threadId }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("regent: Ctrl-C could not stop the headless turn", {
              error: error.message,
            }),
          ),
        );
        continue;
      }
      yield* daemon.dispatch(AttachCancel, { attachId }, { threadId }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("regent: the attach could not be called off", {
            error: error.message,
          }),
        ),
      );
      return {
        _tag: "CalledOff",
        attach,
        hungUp: signal === "hang-up",
      } satisfies CalledOff;
    }
  });
  return yield* Effect.raceFirst(
    Effect.interruptible(awaitClaimable(daemon, threadId, attachId)),
    Effect.interruptible(answer),
  );
}, Effect.scoped);

/**
 * Waits until the asked-for attach is ready for its TUI, then reports this process as its
 * wrapper with a token it makes. With `pane`, the wait is shown in this terminal and answers its
 * signals (`waitInPane`): call it uninterruptibly, as `attachHere` does.
 */
const claimAsked = Effect.fn("wrapper.claimAsked")(function* (
  daemon: DaemonClient.DaemonClient,
  threadId: string,
  attach: AttachResult,
  block: string | undefined,
  options: { readonly pane?: boolean } = {},
) {
  if (attach.attachId === undefined) return { _tag: "Elsewhere", attach } satisfies Elsewhere;
  const attachId = attach.attachId;
  if (options.pane === true) {
    const waited = yield* waitInPane(daemon, threadId, attach);
    if (waited !== undefined) return waited;
  } else {
    yield* awaitClaimable(daemon, threadId, attachId);
  }
  const token = newToken();
  const launch = yield* daemon
    .dispatch(
      AttachWrapperReady,
      {
        attachId,
        token,
        pid: process.pid,
        processStart: processStart(process.pid) ?? "",
        ...(block === undefined ? {} : { block }),
      },
      { threadId },
    )
    .pipe(
      Effect.mapError(
        (error) => new WrapperFailed({ detail: `Regent refused the attach: ${error.message}` }),
      ),
    );
  // A daemon older than this wrapper has no such query: only `regent daemon restart` helps.
  const env = yield* daemon.query(AttachLaunchEnv, { threadId, attachId, token }).pipe(
    Effect.mapError(
      (error) =>
        new WrapperFailed({
          detail: `Regent did not send the Thread's environment: ${error.message}${error.message.includes("has no query named") ? " Run `regent daemon restart` once its Threads are idle." : ""}`,
        }),
    ),
  );
  return { _tag: "Claimed", threadId, attachId, token, launch, env, attach } satisfies Claimed;
});

/**
 * Claims the Thread's attach for a TUI this process runs: the client half of
 * `regent attach --here`, without the waiting pane.
 */
export const claimHere = (
  daemon: DaemonClient.DaemonClient,
  threadId: string,
  options: ClaimOptions = {},
) =>
  askHere(daemon, threadId, options.origin).pipe(
    Effect.flatMap((attach) => claimAsked(daemon, threadId, attach, options.block)),
  );

/**
 * A TUI the wrapper started: its process waits at the gate (`GATE`) until `begin` runs the TUI's
 * own program, or `abandon` ends it without running it.
 */
export interface RunningTui {
  readonly pid: number;
  /** The lease holds it with the pid (`processIdentity.ts`). */
  readonly processStart: string;
  /** Runs the TUI's program, once the daemon has recorded the pid. */
  readonly begin: Effect.Effect<void>;
  /** Ends the process without running the TUI's program: it exits with `GATE_ABANDONED`. */
  readonly abandon: Effect.Effect<void>;
  readonly exited: Effect.Effect<TuiExit>;
  /** Hangs the TUI up, as closing its Rex block would, and kills it if it outlasts the grace. */
  readonly close: Effect.Effect<void>;
}

/** `runChild`, or a test's fake TUI. */
export type TuiRunner = (
  launch: WrapperLaunch,
  env: Record<string, string>,
) => Effect.Effect<RunningTui, WrapperFailed>;

/** Starts the TUI's process, at its gate, with an inherited terminal. */
export const runChild: TuiRunner = (launch, env) =>
  Effect.callback<RunningTui, WrapperFailed>((resume) => {
    // Closing the Rex block hangs up the terminal. The TUI exits on it; the wrapper must
    // outlive the TUI to report its exit. The TUI reads Ctrl+C from the terminal itself.
    process.on("SIGHUP", () => {});
    process.on("SIGINT", () => {});
    if (!runnable(launch.command, env["PATH"])) {
      resume(Effect.fail(new WrapperFailed({ detail: `${launch.command}: command not found` })));
      return;
    }
    const child = NodeChildProcess.spawn("/bin/sh", ["-c", GATE, launch.command, ...launch.args], {
      cwd: launch.cwd,
      env,
      stdio: ["inherit", "inherit", "inherit", "pipe"],
    });
    const gate = child.stdio[3] as NodeJS.WritableStream & NodeJS.EventEmitter;
    // A child already gone closes the pipe under the write: its exit says so.
    gate.on("error", () => {});
    const open = (line: string) => Effect.sync(() => void gate.end(line));
    const exited = new Promise<TuiExit>((done) =>
      child.once("exit", (code, signal) => done({ code, signal })),
    );
    child.once("error", (error) =>
      resume(Effect.fail(new WrapperFailed({ detail: `${launch.command}: ${error.message}` }))),
    );
    // Only this child, never its process group: the group may hold the shell that ran us.
    const signal = (name: NodeJS.Signals) =>
      Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill(name);
      });
    const close = signal("SIGHUP").pipe(
      Effect.andThen(Effect.sleep(CLOSE_GRACE)),
      Effect.andThen(signal("SIGKILL")),
    );
    child.once("spawn", () =>
      resume(
        Effect.succeed({
          pid: child.pid!,
          processStart: processStart(child.pid!) ?? "",
          begin: open("go\n"),
          abandon: open(""),
          exited: Effect.promise(() => exited),
          close,
        }),
      ),
    );
    // The TUI is the terminal's: signals other than SIGTERM reach it through the tty. runMain
    // listens for SIGTERM throughout, so one that arrives before this line is handled after it;
    // this runs, rather than runMain exiting first, because `attachHere` is uninterruptible (#209).
    process.on("SIGTERM", () => child.kill("SIGTERM"));
  });

type ConnectError =
  | DaemonStartFailed
  | DaemonRestartBlocked
  | SocketPathTooLong
  | DaemonUnreachable
  | HandshakeRejected
  | ConnectionLost;

/** How the wrapper reaches the daemon: the CLI's socket, or a test's. */
export interface TuiConnection {
  /** The socket the TUI's launch env names. */
  readonly socket: string;
  /** A connection to report on, starting the daemon if it is gone (`connectOrStart`). */
  readonly report: Effect.Effect<DaemonClient.DaemonClient, ConnectError, Scope.Scope>;
  /** A connection to listen for instructions on. It never starts a daemon. */
  readonly listen: Effect.Effect<DaemonClient.DaemonClient, ConnectError, Scope.Scope>;
}

/** The CLI's connection: the daemon at `paths`. */
const cliConnection = (paths: StatePaths): TuiConnection => ({
  socket: paths.socket,
  report: connectOrStart(paths, { client: "wrapper" }),
  listen: DaemonClient.connect(paths.socket, { client: "wrapper" }),
});

/** The listen for instructions ended without one: the daemon went away or ended the stream. */
class NotListening extends Schema.TaggedError<NotListening>()("NotListening", {}) {}

/**
 * Listens for the daemon's instructions to this wrapper until it is told to close its TUI, or that
 * the attach is over, and closes the TUI either way. A daemon that is gone, or restarts, is
 * listened to again once it is back; this never starts one.
 */
const listenForClose = (connection: TuiConnection, claimed: Claimed, tui: RunningTui) =>
  Effect.scoped(
    Effect.gen(function* () {
      const daemon = yield* connection.listen;
      const first = yield* daemon
        .subscribe(AttachInstructions, {
          threadId: claimed.threadId,
          attachId: claimed.attachId,
          token: claimed.token,
        })
        .pipe(Stream.runHead);
      if (first._tag === "None") return yield* new NotListening();
      return first.value.instruction;
    }),
  ).pipe(
    Effect.retry({
      while: (error) =>
        error._tag === "NotListening" ||
        error._tag === "DaemonUnreachable" ||
        error._tag === "ConnectionLost",
      schedule: Schedule.spaced(LISTEN_RETRY),
    }),
    // A refusal says the attach is over, as a daemon that restarted without it says (#737).
    Effect.catchTags({
      CallFailed: (error) =>
        error.error.code === "rejected" ? Effect.succeed("over" as const) : Effect.fail(error),
    }),
    // Either way the TUI goes: one whose attach is over runs untracked.
    Effect.andThen(tui.close),
    Effect.catch((error) =>
      Effect.logWarning("regent: the wrapper stopped listening for regent detach", {
        error: error.message,
      }),
    ),
  );

/**
 * Runs the claimed attach's TUI to its exit, reporting its start and its exit.
 *
 * Call it uninterruptibly, as `attachHere` does: `NodeRuntime.runMain` interrupts the CLI on
 * SIGTERM or SIGINT, which would end the wrapper before its TUI and leave the Thread attached
 * (#209). The wrapper passes SIGTERM on instead, and a pending interrupt ends the CLI only once
 * the exit is reported. A TUI that ignores SIGTERM keeps the wrapper waiting; SIGKILL to the TUI
 * ends both. A test interrupts it to end it.
 */
export const runTui = Effect.fn("wrapper.runTui")(function* (
  claimed: Claimed,
  connection: TuiConnection,
  runTuiChild: TuiRunner,
) {
  let held:
    | { readonly daemon: DaemonClient.DaemonClient; readonly scope: Scope.Closeable }
    | undefined;
  yield* Effect.addFinalizer(() =>
    held === undefined ? Effect.void : Scope.close(held.scope, Exit.void),
  );
  /** Reports to the daemon as this attach: `send` adds its id and token. */
  const report = Effect.fn("wrapper.report")(function* <A>(
    type: string,
    send: (
      daemon: DaemonClient.DaemonClient,
      proof: { readonly attachId: string; readonly token: string },
      options: DaemonClient.DispatchOptions,
    ) => Effect.Effect<A, DaemonClient.CallError>,
  ) {
    if (held === undefined) {
      const scope = yield* Scope.make();
      const daemon = yield* connection.report.pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      held = { daemon, scope };
    }
    const proof = { attachId: claimed.attachId, token: claimed.token };
    const options = {
      commandId: `wrapper:${claimed.attachId}:${type}`,
      threadId: claimed.threadId,
    };
    return yield* send(held.daemon, proof, options).pipe(
      Effect.tapError((error) =>
        error._tag === "ConnectionLost"
          ? Effect.suspend(() => {
              const lost = held;
              held = undefined;
              return lost === undefined ? Effect.void : Scope.close(lost.scope, Exit.void);
            })
          : Effect.void,
      ),
    );
  });

  const env = launchEnv({
    threadId: claimed.threadId,
    socketPath: connection.socket,
    token: claimed.token,
    headless: false,
    thread: claimed.env.env,
    roleNames: claimed.env.roleNames,
    // This process's env is the pane the TUI runs in, so its terminal, color, and pane variables are
    // the TUI's own. Nothing else of it is: not its PATH, which in a layout's pane is Rex's (#497).
    pane: tuiPaneEnv(process.env),
  });
  /**
   * Reports, retrying a report that did not reach the daemon, on the same command id, and starting
   * the daemon if it is gone. A refusal is final. Whether the daemon recorded it.
   */
  const reportRetried = Effect.fn("wrapper.reportRetried")(function* (
    what: string,
    type: string,
    send: Parameters<typeof report>[1],
  ) {
    let attempt = 0;
    while (true) {
      attempt++;
      const reported = yield* Effect.result(report(type, send));
      if (reported._tag === "Success") return true;
      const error = reported.failure;
      if (error._tag === "CallFailed" || attempt >= REPORT_ATTEMPTS) {
        yield* Effect.logWarning(`regent: the TUI's ${what} was not recorded`, {
          error: error.message,
        });
        return false;
      }
      yield* Effect.sleep(Duration.seconds(attempt));
    }
  });

  const child = yield* runTuiChild(claimed.launch, env);
  const recorded = yield* reportRetried("start", AttachStarted.name, (daemon, proof, options) =>
    daemon.dispatch(
      AttachStarted,
      { ...proof, pid: child.pid, processStart: child.processStart },
      options,
    ),
  );
  // Only a pid the daemon watches runs the TUI (#737). Unrecorded, as when the attach is over
  // (#521), the process exits at its gate, and its exit is reported as any TUI's is.
  yield* recorded ? child.begin : child.abandon;
  const listening = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(listening, Exit.void));
  yield* listenForClose(connection, claimed, child).pipe(
    // It listens until the TUI exits, and closing `listening` must be able to end it.
    Effect.interruptible,
    Effect.forkIn(listening),
  );
  const exit = yield* child.exited;
  yield* Scope.close(listening, Exit.void);

  // Retried: the Thread must not stay attached.
  yield* reportRetried("exit", AttachExited.name, (daemon, proof, options) =>
    daemon.dispatch(AttachExited, { ...proof, code: exit.code, signal: exit.signal }, options),
  );
  return exit;
}, Effect.scoped);

/**
 * `regent attach --here`: waits for the handoff in the pane, then runs the TUI there. Uninterruptible,
 * as `runMain` interrupts on SIGINT, which here is Ctrl-C's "stop the turn now" (#501), after which
 * the TUI must still start. The wait answers its own signals (`waitInPane`).
 */
export const attachHere = Effect.fn("wrapper.attachHere")(function* (
  paths: StatePaths,
  daemon: DaemonClient.DaemonClient,
  threadId: string,
  attach: AttachResult,
  block: string | undefined,
) {
  const claimed = yield* claimAsked(daemon, threadId, attach, block, { pane: true });
  if (claimed._tag !== "Claimed") return claimed;
  const exit = yield* runTui(claimed, cliConnection(paths), runChild);
  return { _tag: "Exited" as const, exit };
}, Effect.uninterruptible);
