/**
 * Git and shell for workspace providers (#44, "workspace providers").
 *
 * Two kinds of call: quick synchronous reads that a decider may make while it plans a workspace
 * (branch names, HEAD commits; config is read the same way), and runs with a timeout that only
 * effects make (`git worktree add`, the user's `create` command). Every call drops the `GIT_DIR`
 * family the daemon may have inherited, as t3code's `unsetInheritedRepositoryEnv` does, so a
 * command never acts on another repository.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Short git reads run synchronously from deciders; runs need a kill on timeout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Variables that would point git at a repository other than the one asked. */
const INHERITED_GIT = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
];

const cleanEnv = (
  extra: Readonly<Record<string, string>> = {},
  base = process.env,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...base, ...extra };
  for (const key of INHERITED_GIT) delete env[key];
  return env;
};

/** A git or shell run that failed: what ran, and the tail of its stderr. */
export class WorkspaceCommandFailed extends Schema.TaggedError<WorkspaceCommandFailed>()(
  "WorkspaceCommandFailed",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const STDERR_TAIL_CHARS = 2000;

/** The last `chars` characters of `text`, trimmed. */
const tail = (text: string, chars = STDERR_TAIL_CHARS) => {
  const trimmed = text.trim();
  return trimmed.length > chars ? `…${trimmed.slice(-chars)}` : trimmed;
};

// --- Synchronous reads, for deciders ---------------------------------------------------------

/** git's stdout, trimmed, or undefined when git fails. */
export const gitRead = (cwd: string, args: ReadonlyArray<string>): string | undefined => {
  try {
    return NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: cleanEnv(),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    }).trim();
  } catch {
    return undefined;
  }
};

/**
 * Runs git for a decider that must change a ref before it commits (#780): undefined when it
 * succeeds, else git's stderr. Quick ref updates only, as `gitRead`'s reads are.
 */
export const gitChange = (cwd: string, args: ReadonlyArray<string>): string | undefined => {
  try {
    NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: cleanEnv(),
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 30_000,
    });
    return undefined;
  } catch (error) {
    const stderr = (error as { readonly stderr?: unknown }).stderr;
    return tail(typeof stderr === "string" && stderr.trim() !== "" ? stderr : String(error));
  }
};

/**
 * git's exit status and raw stdout, given `input` on stdin, or undefined when git could not run
 * to an exit (not found, killed, timed out). Bytes, not text: a diff need not be UTF-8.
 */
export const gitProbe = (
  cwd: string,
  args: ReadonlyArray<string>,
  input?: Uint8Array,
): { readonly status: number; readonly stdout: Buffer } | undefined => {
  const result = NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    env: cleanEnv(),
    ...(input === undefined ? {} : { input }),
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    timeout: 30_000,
    // A diff fed to `git patch-id` can be far past the 1 MiB default.
    maxBuffer: 256 * 1024 * 1024,
  });
  return result.error !== undefined || result.status === null
    ? undefined
    : { status: result.status, stdout: result.stdout };
};

/** The commit `ref` names in `repo`, or undefined. */
export const commitOf = (repo: string, ref: string) =>
  gitRead(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);

/**
 * The checkouts of the git repository holding `dir`, main and worktrees, or none outside git.
 * Follows t3code's `listGitCheckouts` (`apps/server/src/cli/thread.ts`, commit ab091df).
 */
export const checkoutsOf = (dir: string): ReadonlyArray<string> => {
  const list = (args: ReadonlyArray<string>) =>
    gitRead(dir, ["worktree", "list", "--porcelain", ...args]);
  // Pre-2.36 git rejects `worktree list -z`; its line output becomes NUL records.
  const stdout = list(["-z"]) ?? list([])?.replaceAll("\n", "\0") ?? "";
  return stdout.split("\0\0").flatMap((record) => {
    const [first = "", ...attributes] = record.split("\0");
    const prunable = attributes.some((attribute) => attribute.startsWith("prunable"));
    return first.startsWith("worktree ") && !attributes.includes("bare") && !prunable
      ? [first.slice("worktree ".length)]
      : [];
  });
};

/** The repo's local branch names. */
export const localBranches = (repo: string): ReadonlyArray<string> =>
  (gitRead(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]) ?? "")
    .split("\n")
    .filter((line) => line !== "");

/** Whether `path` exists and is not an empty directory. */
export const occupied = (path: string) => {
  try {
    const stat = NodeFS.statSync(path);
    return !stat.isDirectory() || NodeFS.readdirSync(path).length > 0;
  } catch {
    return false;
  }
};

// --- Runs with a timeout, for effects --------------------------------------------------------

export interface RunResult {
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `argv` in `cwd` and succeeds on exit 0. A run past `timeoutMs` is killed with its process
 * group, so a hung `create` command cannot hold its project's lock forever.
 */
export const run = (
  argv: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    /** What the error names, such as "The workspace create command". */
    readonly label?: string;
  },
): Effect.Effect<RunResult, WorkspaceCommandFailed> => {
  const label = options.label ?? argv.join(" ");
  const spawned = Effect.callback<RunResult, WorkspaceCommandFailed>((resume) => {
    const [command, ...args] = argv;
    let stdout = "";
    let stderr = "";
    const child = NodeChildProcess.spawn(command!, args, {
      cwd: options.cwd,
      env: cleanEnv(options.env),
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so a timeout kills whatever the command started too.
      detached: true,
    });
    child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-STDERR_TAIL_CHARS * 2);
    });
    child.once("error", (error) =>
      resume(Effect.fail(new WorkspaceCommandFailed({ detail: `${label}: ${error.message}` }))),
    );
    child.once("close", (code, signal) => {
      if (code === 0) return resume(Effect.succeed({ stdout, stderr }));
      const how = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`;
      const said = tail(stderr) || tail(stdout);
      resume(
        Effect.fail(
          new WorkspaceCommandFailed({
            detail: `${label} ${how}${said === "" ? "." : `: ${said}`}`,
          }),
        ),
      );
    });
    return Effect.sync(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    });
  });
  return spawned.pipe(
    Effect.timeoutOption(options.timeoutMs),
    // Wall time: a command runs on the OS's clock, and a TestClock would never end the wait.
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
    Effect.flatMap((result) =>
      result._tag === "Some"
        ? Effect.succeed(result.value)
        : Effect.fail(
            new WorkspaceCommandFailed({
              detail: `${label} timed out after ${Math.round(options.timeoutMs / 1000)}s.`,
            }),
          ),
    ),
  );
};

/** Runs git in `cwd`. */
export const git = (cwd: string, args: ReadonlyArray<string>, timeoutMs: number) =>
  run(["git", "-C", cwd, ...args], { cwd, timeoutMs, label: `git ${args.join(" ")}` });

/**
 * Runs git in `cwd` to an exit, whatever its status, for a read whose status says something (an
 * unset config key, a commit that is not an ancestor). Fails only when git could not run or ran
 * past `timeoutMs`.
 */
export const gitExit = (
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<{ readonly exitCode: number; readonly stdout: string }, WorkspaceCommandFailed> =>
  Effect.callback<{ readonly exitCode: number; readonly stdout: string }, WorkspaceCommandFailed>(
    (resume) => {
      const child = NodeChildProcess.execFile(
        "git",
        ["-C", cwd, ...args],
        { cwd, env: cleanEnv({}, env), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => {
          if (error === null) return resume(Effect.succeed({ exitCode: 0, stdout }));
          const code = (error as { readonly code?: unknown }).code;
          resume(
            typeof code === "number" && !error.killed
              ? Effect.succeed({ exitCode: code, stdout })
              : Effect.fail(
                  new WorkspaceCommandFailed({ detail: `git ${args.join(" ")}: ${error.message}` }),
                ),
          );
        },
      );
      return Effect.sync(() => child.kill("SIGKILL"));
    },
  );

/** One worktree as `git worktree list --porcelain` reports it. */
export interface WorktreeEntry {
  readonly path: string;
  /** Its branch's short name, or undefined when detached. */
  readonly branch: string | undefined;
}

export const parseWorktreeList = (porcelain: string): ReadonlyArray<WorktreeEntry> =>
  porcelain
    .split("\n\n")
    .map((block) => {
      const lines = block.split("\n");
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      const ref = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      return path === undefined ? undefined : { path, branch: ref?.replace(/^refs\/heads\//, "") };
    })
    .filter((entry): entry is WorktreeEntry => entry !== undefined);

/** A path with symlinks resolved when it exists, so paths compare equal. */
export const real = (path: string) => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return NodePath.resolve(path);
  }
};
