/**
 * The wait runner port (#710), and its process runner. A start is idempotent per wait: the log is
 * created exclusively, so a second start spawns nothing and returns the pid the first wrote. The
 * pid is the one `spawn` returned: regent never finds a process by name or pattern (AGENTS.md).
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
import { WaitEnding as WaitEndingSchema } from "./waits.ts";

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

export type WaitEnding = typeof WaitEndingSchema.Type;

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
  /**
   * Kills the wait's whole process group, found by the pid its start captured: SIGTERM, then
   * SIGKILL if any of it is left after a grace period. Returns once the group is gone (or the
   * SIGKILL is sent), with the last lines of its log. A command whose status file shows it
   * already exited is not signalled, since its group id may since be another's: the kill
   * returns its `exitCode` instead. Nor is a pid that a process other than the wait now holds.
   */
  readonly kill: (
    wait: WaitHandle,
  ) => Effect.Effect<{ readonly tail: string; readonly exitCode?: number }>;
}

/** How many lines of the log a wait's end carries. */
const TAIL_LINES = 20;
/** The most of the log's end read for the tail. */
const TAIL_BYTES = 16_384;
/** How often a pid this process did not spawn is checked, after a restart or a replay. */
const PID_POLL_MS = 1_000;
/** How long a killed wait's process group has to exit after SIGTERM, before SIGKILL. */
const KILL_GRACE = Duration.seconds(5);
/** How often a killed process group is checked for its end. */
const KILL_POLL_MS = 50;

/**
 * A pause on the wall clock, not the daemon's `Clock`: the process it waits on runs in real time,
 * and a test's TestClock, which nothing advances for a forked watch, must not hold it still.
 */
const wallPause = (ms: number) =>
  Effect.callback<void>((resume) => {
    // @effect-diagnostics-next-line globalTimersInEffect:off -- Wall-clock on purpose, as the doc above says.
    const timer = setTimeout(() => resume(Effect.void), ms);
    return Effect.sync(() => clearTimeout(timer));
  });
const pidPollPause = wallPause(PID_POLL_MS);

/**
 * Runs as `sh -c WRAPPER regent-wait <status file> <pid file> <command> <args…>`. The wrapper
 * records its own pid first, so a daemon that stops before it writes the pid file still leaves the
 * pid for a replay. `env` runs the command as a program, so a shell builtin such as `exit` cannot
 * end the wrapper before it records the status. Each file is written whole, then renamed into place.
 */
const WRAPPER = [
  `S=$1; P=$2; shift 2; printf '%s' "$$" > "$P.part" && mv -f "$P.part" "$P"`,
  '/usr/bin/env -- "$@"',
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
      const whole = length < size && lines.length > 1 ? lines.slice(1) : lines;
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

/**
 * Whether the live process `pid` is still this wait's wrapper, whose argv names the wait's status
 * file. A daemon that was down while the command ended may find its pid reused by another
 * process (#717): that process is no wait's, so the watch must not wait on it. This checks the
 * recorded pid; it never looks a process up by name (AGENTS.md).
 */
const runsWait = (pid: number, statusPath: string) => {
  try {
    const args = NodeChildProcess.execFileSync(
      "/bin/ps",
      ["-ww", "-o", "args=", "-p", String(pid)],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return args.includes(statusPath);
  } catch {
    // `ps` exits 1 when the pid is gone; any other failure keeps the pid's own word.
    return alive(pid);
  }
};

/**
 * Signals the process group the pid leads. True when the signal was delivered, false when no
 * process is left in the group. Only ever the captured pid's group (AGENTS.md).
 */
const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export interface ProcessWaitRunnerOptions {
  /** How long a killed group has after SIGTERM, before SIGKILL. */
  readonly killGrace?: Duration.Input;
}

/** The process runner. Its children are kept so a watch of one it spawned hears its exit. */
export const makeProcessWaitRunner = (options: ProcessWaitRunnerOptions = {}): WaitRunner => {
  const killGrace = Duration.toMillis(Duration.fromInputUnsafe(options.killGrace ?? KILL_GRACE));
  const children = new Map<string, NodeChildProcess.ChildProcess>();

  const start: WaitRunner["start"] = (spawn) =>
    Effect.suspend(() => {
      const files = waitFiles(spawn.dir);
      const [command] = spawn.argv;
      if (command === undefined || command === "") {
        return Effect.fail(new WaitStartFailed({ reason: "The command is empty." }));
      }
      // Started before: never again, even if its working directory has gone since.
      const startedBefore = () => {
        const pid = readNumber(files.pid);
        return pid === undefined
          ? Effect.fail(
              new WaitStartFailed({
                reason: "Regent started it before but did not record its pid.",
              }),
            )
          : Effect.succeed({ pid });
      };
      if (NodeFS.existsSync(files.log)) return startedBefore();
      if (!NodeFS.existsSync(spawn.cwd)) {
        return Effect.fail(
          new WaitStartFailed({ reason: `Its working directory ${spawn.cwd} is missing.` }),
        );
      }
      let log: number;
      try {
        NodeFS.mkdirSync(spawn.dir, { recursive: true });
        log = NodeFS.openSync(files.log, "wx");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return startedBefore();
        return Effect.fail(
          new WaitStartFailed({ reason: `Regent could not create its log: ${String(error)}` }),
        );
      }
      return Effect.callback<{ readonly pid: number }, WaitStartFailed>((resume) => {
        let child: NodeChildProcess.ChildProcess;
        try {
          child = NodeChildProcess.spawn(
            "/bin/sh",
            ["-c", WRAPPER, "regent-wait", files.status, files.pid, ...spawn.argv],
            { cwd: spawn.cwd, env: spawn.env, detached: true, stdio: ["ignore", log, log] },
          );
        } catch (error) {
          resume(
            Effect.fail(
              new WaitStartFailed({ reason: `Regent could not start it: ${String(error)}` }),
            ),
          );
          return;
        } finally {
          NodeFS.closeSync(log);
        }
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
        // A pid another process has taken since is as gone as the wait's own. Its wrapper
        // writes the status just before it exits, so a status file ends the watch too, before
        // the pid can be taken between two polls.
        const { status } = waitFiles(wait.dir);
        if (alive(wait.pid) && runsWait(wait.pid, status)) {
          while (alive(wait.pid) && !NodeFS.existsSync(status)) yield* pidPollPause;
        }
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

  const kill: WaitRunner["kill"] = Effect.fn("WaitRunner.kill")(function* (wait) {
    const files = waitFiles(wait.dir);
    const exitCode = readNumber(files.status);
    if (exitCode !== undefined) return { tail: readTail(files.log), exitCode };
    // A pid of 1 or less would signal far more than the wait: never. A live pid that is not the
    // wait's wrapper was reused, so its group is another's (#717). A dead wrapper's group id
    // cannot be reused while any of its group is left, so that group is still the wait's.
    const reused = alive(wait.pid) && !runsWait(wait.pid, files.status);
    if (wait.pid > 1 && !reused && signalGroup(wait.pid, "SIGTERM")) {
      const polls = Math.ceil(killGrace / KILL_POLL_MS);
      let left = true;
      for (let poll = 0; poll < polls && left; poll++) {
        yield* wallPause(KILL_POLL_MS);
        left = signalGroup(wait.pid, 0);
      }
      if (left) signalGroup(wait.pid, "SIGKILL");
    }
    return { tail: readTail(files.log) };
  });

  return { start, watch, kill };
};
