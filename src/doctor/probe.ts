/**
 * What `regent doctor` checks share: the report types, the host it looks at, running a CLI with a
 * timeout, and reading files without failing. The checks themselves live in `doctor.ts` and, per
 * harness, in each harness's own `doctor.ts` (ADR-0010). See `doctor.ts` for the prior art.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads Claude's and regent's files synchronously; none of them is large.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { type Entry, entryPath, type Layout } from "../regentFiles.ts";
import { parseVersion } from "../version.ts";

const COMMAND_TIMEOUT = Duration.seconds(5);

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  /** Stable, for `--json` readers: `node`, `claude`, `pi`, `rex`, `claude-plugin`, ... */
  readonly id: string;
  readonly status: CheckStatus;
  readonly summary: string;
  /** What to run or change, when the status is not ok. */
  readonly fix?: string;
  /**
   * The fix as a shell command to run as is, set only where `fix` is exactly that. `regent init`
   * runs it; `fix` is text for a person, which may be prose.
   */
  readonly command?: string;
  /** The project a `claude-trust` check is about. */
  readonly project?: string;
}

/** Where doctor looks. Tests point every path at a temporary directory. */
export interface DoctorHost {
  /** PATH, CLAUDE_CONFIG_DIR, and anything else the probed commands read. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly nodeVersion: string;
  /** The Bun a compiled regent carries, which reports the Node version it is compatible with. */
  readonly bunVersion?: string | undefined;
  readonly stateDir: string;
  readonly configDir: string;
  readonly platform: NodeJS.Platform;
  /**
   * Where system paths start: `/` on a real host. Each harness's checks find its system files
   * (Claude's managed settings) under it.
   */
  readonly systemRoot: string;
  /** The root regent runs from (a checkout or the installed package), where each adapter lives. */
  readonly repoRoot: string;
  /** What `repoRoot` is, which decides how doctor says to repair it. */
  readonly layout: Layout;
  /** The build regent runs (`BUILD_VERSION`), which others are compared with. */
  readonly build: string;
  /**
   * Where the adapters each Thread loads live (#555): the running daemon's root, or the managed
   * install's `current` link when that is where the daemon runs. `runDoctor` sets it; `repoRoot`
   * when unset or when no daemon reports its root.
   */
  readonly adapterRoot?: string;
}

/** Where each Thread's launches load the adapters from. See `DoctorHost.adapterRoot`. */
export const adapterRoot = (host: DoctorHost): string => host.adapterRoot ?? host.repoRoot;

/** The release tarball's fixed name (#400): installing it again installs the newest release. */
const RELEASE_TARBALL = "https://github.com/bswan0002/regent/releases/latest/download/regent.tgz";

/** An installed regent is repaired or upgraded as a whole, never file by file. */
export const REINSTALL_FIX = `Reinstall Regent, which installs the newest release: \`npm i -g ${RELEASE_TARBALL}\`.`;

/** The fix for one of regent's own files gone missing: git restores a checkout's. */
export const restoreFix = (host: DoctorHost, entry: Entry): string =>
  host.layout === "checkout"
    ? `Restore it from git: \`git -C ${JSON.stringify(host.repoRoot)} checkout -- ${JSON.stringify(entryPath(entry))}\`.`
    : REINSTALL_FIX;

// ---------------------------------------------------------------------------------------------
// Running a command

export type CommandRun =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "TimedOut" }
  | { readonly _tag: "Failed"; readonly detail: string }
  | { readonly _tag: "Ran"; readonly code: number; readonly output: string };

/** Looks `name` up on the host's PATH, so a missing command reads as missing, not as a spawn error. */
export const findOnPath = (name: string, env: DoctorHost["env"]): string | undefined => {
  for (const directory of (env.PATH ?? "").split(NodePath.delimiter)) {
    if (directory === "") continue;
    const candidate = NodePath.join(directory, name);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      if (NodeFS.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
};

/** Runs `name`, a command on the host's PATH or an absolute path, and collects its output. */
export const runCommand = (
  host: DoctorHost,
  name: string,
  args: ReadonlyArray<string>,
  timeout: Duration.Duration = COMMAND_TIMEOUT,
): Effect.Effect<CommandRun> => {
  const path = NodePath.isAbsolute(name) ? name : findOnPath(name, host.env);
  if (path === undefined) return Effect.succeed({ _tag: "Missing" });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(host.env)) if (value !== undefined) env[key] = value;
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(path, args, {
        env,
        extendEnv: false,
        stdin: "ignore",
        forceKillAfter: Duration.seconds(1),
      }),
    );
    const [output, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.all)), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { _tag: "Ran", code: Number(code), output } satisfies CommandRun;
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(timeout),
    Effect.map(Option.getOrElse((): CommandRun => ({ _tag: "TimedOut" }))),
    Effect.catch((error) => Effect.succeed<CommandRun>({ _tag: "Failed", detail: error.message })),
    Effect.provide(NodeServices.layer),
  );
};

const firstLine = (output: string) => output.trim().split("\n")[0] ?? "";

export const describeRunFailure = (name: string, run: Exclude<CommandRun, { _tag: "Missing" }>) => {
  switch (run._tag) {
    case "TimedOut":
      return `\`${name}\` did not answer within ${Duration.format(COMMAND_TIMEOUT)}.`;
    case "Failed":
      return `\`${name}\` could not be run: ${run.detail}`;
    case "Ran":
      return run.code === 0
        ? `\`${name}\` printed no version: ${firstLine(run.output)}`
        : `\`${name}\` exited with code ${run.code}: ${firstLine(run.output)}`;
  }
};

// ---------------------------------------------------------------------------------------------
// Reading files

type JsonFile =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Invalid"; readonly detail: string }
  | { readonly _tag: "Read"; readonly value: unknown };

export const readJson = (path: string): JsonFile => {
  let text: string;
  try {
    text = NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { _tag: "Absent" }
      : { _tag: "Invalid", detail: String(error) };
  }
  try {
    return { _tag: "Read", value: JSON.parse(text) };
  } catch (error) {
    return { _tag: "Invalid", detail: String(error) };
  }
};

export const readText = (path: string): string | undefined => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const realPath = (path: string): string => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return NodePath.resolve(path);
  }
};

/** Every file under `dir`, as paths relative to it. */
export const listFiles = (dir: string): Array<string> => {
  const files: Array<string> = [];
  const walk = (relative: string) => {
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(NodePath.join(dir, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = NodePath.join(relative, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk("");
  return files.toSorted();
};

/** A harness CLI's version, or the check that fails because it has none. */
export const probeVersion = Effect.fn("doctor.probeVersion")(function* (
  host: DoctorHost,
  id: string,
  missing: { readonly summary: string; readonly fix: string },
) {
  const run = yield* runCommand(host, id, ["--version"]);
  if (run._tag === "Missing") return { id, status: "fail", ...missing } satisfies Check;
  const version = run._tag === "Ran" && run.code === 0 ? parseVersion(run.output) : undefined;
  if (version !== undefined) return version;
  return {
    id,
    status: "fail",
    summary: describeRunFailure(`${id} --version`, run),
    fix: `Run \`${id} --version\` to see what is wrong, and reinstall it if it does not start.`,
  } satisfies Check;
});
