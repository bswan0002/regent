/**
 * The attached-run wrapper (#1, "Attach / Detach and the attached-run wrapper"): what a Layout
 * runs in the Rex block. It reads its private launch file, tells the Daemon it is ready (getting
 * the TUI's command line back), starts the TUI as its child with regent's launch env, reports
 * the TUI's pid, waits, and reports its exit, which Detaches the Thread. The Lease thus holds a
 * real pid, and the exit is reported even when the Rex block is closed: the wrapper ignores the
 * SIGHUP that closing it sends, outlives the TUI, and only then exits.
 *
 * The exit report is retried, starting the Daemon if it is gone, so a TUI that outlives a Daemon
 * restart still Detaches. t3code has no counterpart (ADR-0003); its provider processes are the
 * server's own children.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The wrapper reads its launch file and runs the TUI as a child with an inherited terminal, which only node:child_process gives.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import type * as Connection from "../client/Connection.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import type { DispatchResult } from "../engine/Engine.ts";
import { ownPaneEnv } from "../env.ts";
import { launchEnv } from "../headless/launchEnv.ts";
import { processStart } from "../headless/processIdentity.ts";
import { statePaths } from "../paths.ts";
import {
  ATTACH_EXITED,
  ATTACH_STARTED,
  ATTACH_WRAPPER_READY,
  LaunchFile,
  type WrapperLaunch,
} from "./AttachModule.ts";

const decodeLaunchFile = Schema.decodeUnknownEffect(Schema.fromJsonString(LaunchFile));

/** Tries to report the TUI's exit this many times, a second apart and more. */
const EXIT_REPORT_ATTEMPTS = 10;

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

/** Runs the TUI with an inherited terminal and resolves on its exit. */
const runChild = (launch: WrapperLaunch, env: Record<string, string>) =>
  Effect.callback<{ readonly pid: number; readonly exited: Promise<TuiExit> }, WrapperFailed>(
    (resume) => {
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
      child.once("spawn", () => resume(Effect.succeed({ pid: child.pid!, exited })));
      // The TUI is the terminal's: signals other than SIGTERM reach it through the tty.
      process.on("SIGTERM", () => child.kill("SIGTERM"));
    },
  );

export const runWrapper = Effect.fn("wrapper.runWrapper")(function* (
  launchFilePath: string,
  /** The Rex block the wrapper runs in (`REX_BLOCK`), so a later Attach can focus it. */
  block: string | undefined,
) {
  const text = yield* Effect.try({
    try: () => NodeFS.readFileSync(launchFilePath, "utf8"),
    catch: (error) =>
      new WrapperFailed({ detail: `cannot read the launch file ${launchFilePath}: ${error}` }),
  });
  // One use only: the token in it proves this wrapper to the Daemon.
  NodeFS.rmSync(launchFilePath, { force: true });
  const launch = yield* decodeLaunchFile(text).pipe(
    Effect.mapError((error) => new WrapperFailed({ detail: `bad launch file: ${error.message}` })),
  );
  const paths = statePaths(NodePath.dirname(launch.socketPath));

  let held:
    | { readonly connection: Connection.Connection; readonly scope: Scope.Closeable }
    | undefined;
  const dispatch = Effect.fn("wrapper.dispatch")(function* (type: string, payload: object) {
    if (held === undefined) {
      const scope = yield* Scope.make();
      const connection = yield* connectOrStart(paths, { client: "wrapper" }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      held = { connection, scope };
    }
    const reply = yield* held.connection
      .call({
        type: "dispatch",
        command: {
          commandId: `wrapper:${launch.attachId}:${type}`,
          type,
          threadId: launch.threadId,
          payload: { attachId: launch.attachId, token: launch.token, ...payload },
        },
      })
      .pipe(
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
    return (reply as DispatchResult).result;
  });

  const tui = (yield* dispatch(ATTACH_WRAPPER_READY, {
    pid: process.pid,
    processStart: processStart(process.pid) ?? "",
    ...(block === undefined ? {} : { block }),
  }).pipe(
    Effect.mapError(
      (error) => new WrapperFailed({ detail: `regent refused the Attach: ${error.message}` }),
    ),
  )) as WrapperLaunch;

  const env = launchEnv({
    threadId: launch.threadId,
    socketPath: launch.socketPath,
    token: launch.token,
    headless: false,
    roleEnv: tui.env,
    // This process's env is the pane regent's Layout opened, so its pane variables are the TUI's own.
    ownPane: ownPaneEnv(process.env),
  });
  const child = yield* runChild(tui, env);
  yield* dispatch(ATTACH_STARTED, {
    pid: child.pid,
    processStart: processStart(child.pid) ?? "",
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("regent: the TUI's start was not recorded", { error: error.message }),
    ),
  );
  const exit = yield* Effect.promise(() => child.exited);

  // Retried, starting the Daemon if it is gone: the Thread must not stay Attached.
  let attempt = 0;
  while (true) {
    attempt++;
    const reported = yield* Effect.result(
      dispatch(ATTACH_EXITED, { code: exit.code, signal: exit.signal }),
    );
    if (reported._tag === "Success") break;
    const error = reported.failure;
    // A refusal is final: the Attach is already over.
    if (error._tag === "CallFailed" || attempt >= EXIT_REPORT_ATTEMPTS) {
      yield* Effect.logWarning("regent: the TUI's exit was not recorded", { error: error.message });
      break;
    }
    yield* Effect.sleep(Duration.seconds(attempt));
  }
  if (held !== undefined) yield* Scope.close(held.scope, Exit.void);
  return exit;
});
