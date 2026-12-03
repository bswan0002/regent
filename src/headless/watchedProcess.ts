/**
 * A Harness process under the Daemon's supervision: it leads its own process group, beside a
 * watcher that stops the group if the Daemon dies, and stops with TERM, a grace, then KILL. The
 * Claude Driver, the Codex app-server transport and the pi RPC transport each run their
 * process here (#296).
 *
 * Prior art: t3code's Claude launcher (`ClaudeAdapterV2.ts:421-490`, `CLAUDE_GROUP_WATCH_SCRIPT`)
 * for the watcher, and its pi transport (`packages/provider-pi/src/server/rpc.ts`, commit
 * 73c1866) for terminate. Deviations, each with its reason:
 * - POSIX only: regent runs on macOS and Linux.
 * - t3code's fd 4 launch gate is left out. It orders a process-ownership record before the CLI
 *   runs, and regent records the Lease after spawn instead.
 * - When the child exits, the rest of its group is killed at once. The watcher ignores TERM, so
 *   otherwise the group outlives the child and terminate waits out the whole grace (#258).
 * - Node's `child_process` rather than Effect's spawner, which owns process-group teardown of its
 *   own: the Agent SDK takes the Node child itself, and one teardown is easier to reason about.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Spawns the process group, signals it, and removes the cleanup directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeSink from "@effect/platform-node/NodeSink";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Sink from "effect/Sink";
import type * as Stream from "effect/Stream";

class WatchedProcessError extends Schema.TaggedError<WatchedProcessError>()("WatchedProcessError", {
  operation: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Harness process ${this.operation} failed.`;
  }
}

/**
 * Runs as `sh -c WATCH_SCRIPT <name> <cleanup directory> <cwd> <command> <args…>`. The watcher
 * reads fd 3, a pipe only the Daemon holds, so it sees EOF only when the Daemon dies: a Harness
 * keeps working after its stdio pipes close. It ignores TERM so that it can follow up with KILL.
 * The cwd is entered by the shell rather than as a native cwd.
 */
const WATCH_SCRIPT = [
  "D=$1; shift",
  `{ trap '' TERM; read -r _ <&3; kill -TERM 0; [ -z "$D" ] || rm -rf -- "$D"; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &`,
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

export interface WatchedProcessOptions {
  /** The shell's argv[0], which names the process in `ps`, such as `regent-pi`. */
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** How long terminate waits for the child after TERM before it sends KILL. */
  readonly grace: Duration.Input;
  /** Removed once the process is gone: when it exits, or by the watcher if the Daemon dies. */
  readonly cleanupDirectory?: string | undefined;
  /** Aborting it sends the child TERM, as `child_process.spawn`'s `signal` does. */
  readonly signal?: AbortSignal | undefined;
}

export interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface WatchedProcess {
  readonly pid: number;
  /** The Node child, for the Agent SDK, which takes the process itself. */
  readonly child: NodeChildProcess.ChildProcess;
  /** Never ends the child's stdin: some Harnesses exit when it ends. */
  readonly stdin: Sink.Sink<void, Uint8Array | string, never, WatchedProcessError>;
  readonly stdout: Stream.Stream<Uint8Array, WatchedProcessError>;
  readonly stderr: Stream.Stream<Uint8Array, WatchedProcessError>;
  /** Resolves once the child has exited, after the rest of its group is killed. */
  readonly exited: Effect.Effect<ExitStatus>;
  /** TERM to the group, then KILL if the child outlasts the grace; resolves once it exited. */
  readonly terminate: Effect.Effect<void>;
}

/**
 * Starts the process with no scope, for the Agent SDK's synchronous spawn hook. The caller
 * must run `terminate` when done with it. Throws when the shell cannot be spawned.
 */
export const launchWatched = (options: WatchedProcessOptions): WatchedProcess => {
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      WATCH_SCRIPT,
      options.name,
      options.cleanupDirectory ?? "",
      options.cwd,
      options.command,
      ...options.args,
    ],
    {
      env: options.env,
      // fd 3 is the watcher's pipe. The Daemon never writes to it; its EOF is the signal.
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      detached: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  // Node throws an unheard "error"; a failed spawn and an abort both report on it.
  child.on("error", () => {});
  // Writes after the child exits fail with EPIPE, which the stdin Sink reports while it runs.
  child.stdin?.on("error", () => {});
  const pid = child.pid;
  if (pid === undefined) throw new Error(`could not spawn ${options.command}`);

  const exit = Deferred.makeUnsafe<ExitStatus>();
  /** Once the group is KILLed the watcher is gone with it, and the group id may be reused. */
  let groupKilled = false;
  child.once("exit", (code, signal) => {
    // The watcher outlives the child and ignores TERM. The group id cannot be reused while it
    // lives, so this KILL reaches only the watcher and the child's own children.
    if (!groupKilled) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    if (options.cleanupDirectory !== undefined) {
      NodeFS.rmSync(options.cleanupDirectory, { recursive: true, force: true });
    }
    Deferred.doneUnsafe(exit, Exit.succeed({ code, signal }));
  });

  /**
   * Never signals a child Node has reaped, whose pid and group id may since belong to another
   * process. A group already gone, as when the child left it, falls back to the child itself.
   */
  const signalGroup = (signal: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-pid, signal);
      if (signal === "SIGKILL") groupKilled = true;
    } catch {
      child.kill(signal);
    }
  };

  const onError = (operation: string) => (cause: unknown) =>
    new WatchedProcessError({ operation, cause });

  return {
    pid,
    child,
    stdin: NodeSink.fromWritable({
      evaluate: () => child.stdin!,
      onError: onError("write"),
      endOnDone: false,
    }),
    stdout: NodeStream.fromReadable({ evaluate: () => child.stdout!, onError: onError("read") }),
    stderr: NodeStream.fromReadable({ evaluate: () => child.stderr!, onError: onError("read") }),
    exited: Deferred.await(exit),
    terminate: Effect.gen(function* () {
      signalGroup("SIGTERM");
      const done = yield* Deferred.await(exit).pipe(Effect.timeoutOption(options.grace));
      if (Option.isNone(done)) signalGroup("SIGKILL");
      yield* Deferred.await(exit);
    }).pipe(Effect.uninterruptible),
  };
};

/** Starts the process, and terminates it when the caller's scope closes. */
export const spawnWatched = Effect.fn("WatchedProcess.spawn")(function* (
  options: WatchedProcessOptions,
) {
  return yield* Effect.acquireRelease(
    Effect.try({
      try: () => launchWatched(options),
      catch: (cause) => new WatchedProcessError({ operation: "spawn", cause }),
    }),
    (watched) => watched.terminate,
  );
});
