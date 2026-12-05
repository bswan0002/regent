/**
 * The wait runner port (#710): starts a wait's command for its Thread and reports how it ended.
 * Tests swap in a fake that records each start and plays the command's end (`test/fakeWaitRunner.ts`).
 *
 * The process runner starts the command as the user, detached in its own process group, in the
 * Thread's workspace, with stdout and stderr to the wait's log file. A small `sh` wrapper writes
 * the command's exit status to the wait's status file when it exits, so the result outlives the
 * daemon. The pid is the one `spawn` returned, written to the wait's pid file at once: regent never
 * finds a process by name or pattern (AGENTS.md).
 *
 * Starting is idempotent per wait: the log file is created exclusively, so a second start of the
 * same wait, such as a replayed spawn effect, spawns nothing and returns the pid the first wrote.
 *
 * Prior art: Worktrunk's background hooks run detached in their own process group with output to
 * a log file (`.repos/worktrunk/src/commands/process.rs`). t3code's `t3_background_wait` runs
 * nothing itself; regent runs the command so the wait outlives the harness process.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Spawns a detached child into a log file and reads its status file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A wait's files, all in its own directory. */
export const waitFiles = (dir: string) => ({
  log: NodePath.join(dir, "output.log"),
  status: NodePath.join(dir, "status"),
  pid: NodePath.join(dir, "pid"),
});

export interface WaitSpawn {
  readonly waitId: string;
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** The wait's directory, for `waitFiles`. */
  readonly dir: string;
}

export interface WaitHandle {
  readonly waitId: string;
  readonly pid: number;
  readonly dir: string;
}

/** How a wait's command ended: with an exit status, or with none to read. */
export type WaitEnding =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "lost"; readonly detail: string };

export interface WaitEnd {
  readonly ending: WaitEnding;
  /** The last lines of its log. */
  readonly tail: string;
}

class WaitStartFailed extends Schema.TaggedError<WaitStartFailed>()("WaitStartFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface WaitRunner {
  /** Starts the command once; a later start of the same wait returns the first one's pid. */
  readonly start: (spawn: WaitSpawn) => Effect.Effect<{ readonly pid: number }, WaitStartFailed>;
  /**
   * Runs until the command ends, then reports how with `report`, and returns once the report has.
   * The daemon forks it, one per pending wait.
   */
  readonly watch: (
    wait: WaitHandle,
    report: (end: WaitEnd) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

/** How many lines of the log a wait's end carries. */
const TAIL_LINES = 20;
/** The most of the log's end read for the tail. */
const TAIL_BYTES = 16_384;
/** How often a pid this process did not spawn is checked, after a replay. */
const PID_POLL = Duration.seconds(1);

/**
 * Runs as `sh -c WRAPPER regent-wait <status file> <command> <args…>`. Writes the exit status
 * whole, then renames it into place, so a reader never sees half of it.
 */
const WRAPPER = [
  'S=$1; shift; "$@"',
  "c=$?",
  `printf '%s\\n' "$c" > "$S.part" && mv -f "$S.part" "$S"`,
  'exit "$c"',
].join("\n");

/** The last `TAIL_LINES` lines of the log, or empty when it cannot be read. */
const readTail = (logPath: string): string => {
  try {
    const fd = NodeFS.openSync(logPath, "r");
    try {
      const size = NodeFS.fstatSync(fd).size;
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      NodeFS.readSync(fd, buffer, 0, length, size - length);
      const lines = buffer.toString("utf8").replace(/\n$/, "").split("\n");
      // A read that starts mid-file drops its first, partial line.
      const whole = length < size ? lines.slice(1) : lines;
      return whole.slice(-TAIL_LINES).join("\n");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return "";
  }
};

/** The integer a status or pid file holds, or undefined when it is missing or not one. */
const readNumber = (path: string): number | undefined => {
  try {
    const value = Number.parseInt(NodeFS.readFileSync(path, "utf8").trim(), 10);
    return Number.isNaN(value) ? undefined : value;
  } catch {
    return undefined;
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The process runner. Its children are kept so a watch of one it spawned hears its exit. */
export const makeProcessWaitRunner = (): WaitRunner => {
  const children = new Map<string, NodeChildProcess.ChildProcess>();

  const start: WaitRunner["start"] = (spawn) =>
    Effect.suspend(() => {
      const files = waitFiles(spawn.dir);
      const [command] = spawn.argv;
      if (command === undefined || command === "") {
        return Effect.fail(new WaitStartFailed({ reason: "The command is empty." }));
      }
      if (!NodeFS.existsSync(spawn.cwd)) {
        return Effect.fail(
          new WaitStartFailed({ reason: `Its working directory ${spawn.cwd} is missing.` }),
        );
      }
      NodeFS.mkdirSync(spawn.dir, { recursive: true });
      let log: number;
      try {
        log = NodeFS.openSync(files.log, "wx");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          return Effect.fail(
            new WaitStartFailed({ reason: `Regent could not create its log: ${String(error)}` }),
          );
        }
        // Started before: never again.
        const pid = readNumber(files.pid);
        return pid === undefined
          ? Effect.fail(
              new WaitStartFailed({
                reason: "Regent started it before but did not record its pid.",
              }),
            )
          : Effect.succeed({ pid });
      }
      return Effect.callback<{ readonly pid: number }, WaitStartFailed>((resume) => {
        const child = NodeChildProcess.spawn(
          "/bin/sh",
          ["-c", WRAPPER, "regent-wait", files.status, ...spawn.argv],
          { cwd: spawn.cwd, env: spawn.env, detached: true, stdio: ["ignore", log, log] },
        );
        NodeFS.closeSync(log);
        if (child.pid === undefined) {
          child.once("error", (error) =>
            resume(
              Effect.fail(
                new WaitStartFailed({ reason: `Regent could not start it: ${error.message}` }),
              ),
            ),
          );
          return;
        }
        NodeFS.writeFileSync(files.pid, String(child.pid));
        children.set(spawn.waitId, child);
        // The daemon may stop before it ends: nothing here holds the daemon open.
        child.unref();
        resume(Effect.succeed({ pid: child.pid }));
      });
    });

  /** Waits for the process to end: its exit, if this runner spawned it, else its pid's end. */
  const ended = (wait: WaitHandle) => {
    const child = children.get(wait.waitId);
    if (child === undefined) {
      return Effect.gen(function* () {
        while (alive(wait.pid)) yield* Effect.sleep(PID_POLL);
        return { signal: null as NodeJS.Signals | null };
      });
    }
    return Effect.callback<{ readonly signal: NodeJS.Signals | null }>((resume) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resume(Effect.succeed({ signal: child.signalCode }));
        return;
      }
      child.once("exit", (_code, signal) => resume(Effect.succeed({ signal })));
    });
  };

  const watch: WaitRunner["watch"] = Effect.fn("WaitRunner.watch")(function* (wait, report) {
    const { signal } = yield* ended(wait);
    children.delete(wait.waitId);
    const files = waitFiles(wait.dir);
    const code = readNumber(files.status);
    const ending: WaitEnding =
      code !== undefined
        ? { kind: "exited", code }
        : {
            kind: "lost",
            detail:
              signal === null
                ? "It ended without recording an exit status."
                : `It was killed by ${signal} before it could record an exit status.`,
          };
    yield* report({ ending, tail: readTail(files.log) });
  });

  return { start, watch };
};
