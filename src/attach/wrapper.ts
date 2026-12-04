/**
 * The attached-run wrapper (#1, "attach / detach and the attached-run wrapper"), which is
 * `regent attach <thread> --here` (ADR-0013): what a layout runs in the Rex block, and what the user
 * can type in any terminal.
 *
 * `claimHere` asks for the attach with `here`, which claims the attach a layout started for the
 * Thread or starts its own, waits until the headless process has handed it off, and reports
 * `attach.wrapper-ready` with a token it made, getting the TUI's command line back. `runTui`
 * then starts the TUI as its child with regent's launch env, reports the TUI's pid, waits, and
 * reports its exit, which detaches the Thread. The lease thus holds a real pid, and the exit is
 * reported even when the Rex block is closed: the wrapper ignores the SIGHUP that closing it
 * sends, outlives the TUI, and only then exits.
 *
 * While the TUI runs, the wrapper listens on `attach.instructions`, again after a daemon
 * restart, for `regent detach`'s close (#177): it hangs up the TUI, as closing the Rex block
 * would, and its exit report runs the usual detach.
 *
 * The exit report is retried, starting the daemon if it is gone, so a TUI that outlives a daemon
 * restart still detaches. t3code has no counterpart (ADR-0003); its provider processes are the
 * server's own children.
 *
 * Deviation from #156 ("the launch token reaches it over the socket"): the wrapper makes the
 * token and sends it in its first report, so the daemon keeps only its hash and no stored
 * command result holds it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The wrapper runs the TUI as a child with an inherited terminal, which only node:child_process gives.
import * as NodeChildProcess from "node:child_process";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as DaemonClient from "../client/DaemonClient.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { paneEnv } from "../env.ts";
import { launchEnv } from "../headless/launchEnv.ts";
import { newToken } from "../headless/launchToken.ts";
import { processStart } from "../headless/processIdentity.ts";
import type { StatePaths } from "../paths.ts";
import {
  AttachClaimable,
  AttachExited,
  AttachInstructions,
  AttachLaunchEnv,
  type AttachResult,
  AttachStarted,
  AttachWrapperReady,
  ThreadAttach,
  type WrapperLaunch,
} from "./operations.ts";

/** Tries to report the TUI's exit this many times, a second apart and more. */
const EXIT_REPORT_ATTEMPTS = 10;

/** How long a TUI told to close has after the hangup before it is killed. */
const CLOSE_GRACE = Duration.seconds(10);

/** How long the wrapper waits to listen again for instructions when the daemon is gone. */
const LISTEN_RETRY = Duration.seconds(1);

export class WrapperFailed extends Schema.TaggedError<WrapperFailed>()("WrapperFailed", {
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

export interface ClaimOptions {
  /** The Rex block the attach was asked from (`--rex-block`, else `REX_BLOCK`). */
  readonly origin?: string | undefined;
  /** The Rex block this process runs in (`REX_BLOCK`), so a later attach can focus it. */
  readonly block?: string | undefined;
}

/** Asks for the attach `--here`: it claims the Thread's pending attach, or starts its own. */
const askHere = (daemon: DaemonClient.DaemonClient, threadId: string, origin: string | undefined) =>
  daemon.dispatch(
    ThreadAttach,
    { here: true, ...(origin === undefined ? {} : { origin }) },
    { threadId },
  );

/**
 * Waits until the asked-for attach is ready for its TUI, then reports this process as its
 * wrapper with a token it makes.
 */
export const claimAsked = Effect.fn("wrapper.claimAsked")(function* (
  daemon: DaemonClient.DaemonClient,
  threadId: string,
  attach: AttachResult,
  block: string | undefined,
) {
  if (attach.attachId === undefined) return { _tag: "Elsewhere", attach } satisfies Elsewhere;
  const attachId = attach.attachId;
  const settled = yield* daemon
    .subscribe(AttachClaimable, { threadId, attachId })
    .pipe(Stream.runHead);
  if (settled._tag === "None") {
    return yield* new WrapperFailed({ detail: "The daemon ended attach.claimable early." });
  }
  if (settled.value.state === "ended") {
    return yield* new WrapperFailed({
      detail: `The attach ended before its TUI started: ${settled.value.detail}.`,
    });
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
 * `regent attach --here`.
 */
export const claimHere = (
  daemon: DaemonClient.DaemonClient,
  threadId: string,
  options: ClaimOptions = {},
) =>
  askHere(daemon, threadId, options.origin).pipe(
    Effect.flatMap((attach) => claimAsked(daemon, threadId, attach, options.block)),
  );

interface RunningTui {
  readonly pid: number;
  readonly exited: Promise<TuiExit>;
  /** Hangs the TUI up, as closing its Rex block would, and kills it if it outlasts the grace. */
  readonly close: Effect.Effect<void>;
}

/** Runs the TUI with an inherited terminal and resolves on its exit. */
const runChild = (launch: WrapperLaunch, env: Record<string, string>) =>
  Effect.callback<RunningTui, WrapperFailed>((resume) => {
    // Closing the Rex block hangs up the terminal. The TUI exits on it; the wrapper must
    // outlive the TUI to report its exit. The TUI reads Ctrl+C from the terminal itself.
    process.on("SIGHUP", () => {});
    process.on("SIGINT", () => {});
    const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
      cwd: launch.cwd,
      env,
      stdio: "inherit",
    });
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
    child.once("spawn", () => resume(Effect.succeed({ pid: child.pid!, exited, close })));
    // The TUI is the terminal's: signals other than SIGTERM reach it through the tty. runMain
    // listens for SIGTERM throughout, so one that arrives before this line is handled after it;
    // this runs, rather than runMain exiting first, because `runTui` is uninterruptible (#209).
    process.on("SIGTERM", () => child.kill("SIGTERM"));
  });

/** The listen for instructions ended without one: the daemon went away or ended the stream. */
class NotListening extends Schema.TaggedError<NotListening>()("NotListening", {}) {}

/**
 * Listens for the daemon's instructions to this wrapper until it is told to close its TUI, which
 * it does, or that the attach is over. A daemon that is gone, or restarts, is listened to again
 * once it is back; this never starts one.
 */
const listenForClose = (paths: StatePaths, claimed: Claimed, tui: RunningTui) =>
  Effect.scoped(
    Effect.gen(function* () {
      const daemon = yield* DaemonClient.connect(paths.socket, { client: "wrapper" });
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
    Effect.flatMap((instruction) => (instruction === "close" ? tui.close : Effect.void)),
    Effect.catch((error) =>
      Effect.logWarning("regent: the wrapper stopped listening for regent detach", {
        error: error.message,
      }),
    ),
  );

/**
 * Runs the claimed attach's TUI to its exit, reporting its start and its exit.
 *
 * Uninterruptible: `NodeRuntime.runMain` interrupts the CLI on SIGTERM or SIGINT, which would end
 * the wrapper before its TUI and leave the Thread attached (#209). The wrapper passes SIGTERM on
 * instead, and a pending interrupt ends the CLI only once the exit is reported. A TUI that
 * ignores SIGTERM keeps the wrapper waiting; SIGKILL to the TUI ends both.
 */
export const runTui = Effect.fn("wrapper.runTui")(function* (paths: StatePaths, claimed: Claimed) {
  let held:
    | { readonly daemon: DaemonClient.DaemonClient; readonly scope: Scope.Closeable }
    | undefined;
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
      const daemon = yield* connectOrStart(paths, { client: "wrapper" }).pipe(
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
    socketPath: paths.socket,
    token: claimed.token,
    headless: false,
    thread: claimed.env.env,
    roleNames: claimed.env.roleNames,
    // This process's env is the pane the TUI runs in, so its terminal and pane variables are the
    // TUI's own. Nothing else of it is: not its PATH, which in a layout's pane is Rex's (#497).
    pane: paneEnv(process.env),
  });
  const child = yield* runChild(claimed.launch, env);
  yield* report(AttachStarted.name, (daemon, proof, options) =>
    daemon.dispatch(
      AttachStarted,
      { ...proof, pid: child.pid, processStart: processStart(child.pid) ?? "" },
      options,
    ),
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("regent: the TUI's start was not recorded", { error: error.message }),
    ),
  );
  const listening = yield* Scope.make();
  yield* listenForClose(paths, claimed, child).pipe(
    // It listens until the TUI exits, and closing `listening` must be able to end it.
    Effect.interruptible,
    Effect.forkIn(listening),
  );
  const exit = yield* Effect.promise(() => child.exited);
  yield* Scope.close(listening, Exit.void);

  // Retried, starting the daemon if it is gone: the Thread must not stay attached.
  let attempt = 0;
  while (true) {
    attempt++;
    const reported = yield* Effect.result(
      report(AttachExited.name, (daemon, proof, options) =>
        daemon.dispatch(AttachExited, { ...proof, code: exit.code, signal: exit.signal }, options),
      ),
    );
    if (reported._tag === "Success") break;
    const error = reported.failure;
    // A refusal is final: the attach is already over.
    if (error._tag === "CallFailed" || attempt >= EXIT_REPORT_ATTEMPTS) {
      yield* Effect.logWarning("regent: the TUI's exit was not recorded", { error: error.message });
      break;
    }
    yield* Effect.sleep(Duration.seconds(attempt));
  }
  if (held !== undefined) yield* Scope.close(held.scope, Exit.void);
  return exit;
}, Effect.uninterruptible);
