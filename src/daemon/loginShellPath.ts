/**
 * The daemon's PATH, from the user's login shell (#480). The daemon reads it once at startup and
 * puts it first in its own PATH, which every headless launch and hook copies (`../env.ts`). The
 * shell that happened to start the daemon, an IDE task's or cron's, then decides little.
 *
 * Copied in part from t3code (commit 73c1866, MIT, see THIRD_PARTY_NOTICES.md):
 * `buildEnvironmentCaptureCommand` and `extractEnvironmentValues` from
 * `packages/shared/src/shell.ts`, and the probe from `refreshPathFromLoginShell` in
 * `apps/server/src/os-jank.ts`: the user's own shell only, `-ilc`, a 5 s bound, and a failure
 * leaves PATH alone.
 *
 * Deviations: it reads PATH and `__MISE_DIFF` only; t3code's server also reads JAVA_HOME,
 * FNM_MULTISHELL_PATH, and its own flags. There is no 20 s retry for a slow shell and no launchctl
 * fallback, which t3code's synchronous `fixPath` has: a daemon start waits on this, and today's
 * PATH is the fallback. Nushell's capture is dropped: its PATH falls back.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The shell's name and os.userInfo's login shell.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { mergePathEntries } from "../env.ts";
import * as HostProcess from "../HostProcess.ts";

// __MISE_DIFF is mise's record of the PATH entries it added. It must travel with the shell's
// PATH, or `mise x` can rebuild PATH behind a same-named wrapper that then re-runs itself forever.
const NAMES = ["PATH", "__MISE_DIFF"] as const;

const LOGIN_SHELL_TIMEOUT = Duration.seconds(5);

const startMarker = (name: string) => `__REGENT_ENV_${name}_START__`;
const endMarker = (name: string) => `__REGENT_ENV_${name}_END__`;

const DEBUG_TRAP_SHELLS = new Set(["bash", "zsh", "sh", "ksh", "ksh93"]);
const POSIX_SYNTAX = { assignment: "__REGENT_PRINTENV=$(", orElse: " || " };
const CAPTURE_SYNTAX = new Map(
  [...DEBUG_TRAP_SHELLS, "dash", "ash"].map((shell) => [shell, POSIX_SYNTAX] as const),
).set("fish", { assignment: "set -l __REGENT_PRINTENV (", orElse: "; or " });

const nonEmpty = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

const userLoginShell = () => {
  try {
    return nonEmpty(NodeOS.userInfo().shell ?? undefined);
  } catch {
    return undefined;
  }
};

/** `$SHELL`, else the account's login shell, else the platform's default. */
export const loginShell = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  userShell: string | undefined,
): string | undefined =>
  nonEmpty(env["SHELL"]) ??
  userShell ??
  (platform === "darwin" ? "/bin/zsh" : platform === "linux" ? "/bin/bash" : undefined);

/**
 * A command for `shell -ilc` that prints each of `names` between markers, so a profile's own
 * output around it is ignored. `printenv` is looked up on the shell's PATH, then on
 * `inheritedPath`, then at /usr/bin, since a profile may leave PATH without it.
 */
export const buildEnvironmentCaptureCommand = (
  shell: string,
  names: ReadonlyArray<string>,
  inheritedPath: string,
): string => {
  const executable = NodePath.basename(shell).toLowerCase();
  const lookup = `/bin/sh -c 'command -v printenv || { [ -n "$1" ] && PATH="$1" command -v printenv; } || printf %s /usr/bin/printenv' regent '${inheritedPath.replaceAll("'", "'\\''")}'`;
  const syntax = CAPTURE_SYNTAX.get(executable);
  const capture = names
    .map((name) =>
      [
        `printf '%s\\n' '${startMarker(name)}'`,
        syntax === undefined
          ? `printenv ${name} || true`
          : `printenv ${name}${syntax.orElse}"$__REGENT_PRINTENV" ${name}${syntax.orElse}true`,
        `printf '%s\\n' '${endMarker(name)}'`,
      ].join("; "),
    )
    .join("; ");
  const command = syntax === undefined ? capture : `${syntax.assignment}${lookup}); ${capture}`;
  // A DEBUG trap that echoes each command (e.g. into the terminal title) would print the markers.
  // OpenBSD ksh exits on `trap - DEBUG`, so it is tried in a subshell first.
  return DEBUG_TRAP_SHELLS.has(executable)
    ? `(trap - DEBUG) 2>/dev/null && trap - DEBUG; ${command}`
    : command;
};

/** The values `buildEnvironmentCaptureCommand` printed; an unset or empty one is left out. */
export const extractEnvironmentValues = (
  output: string,
  names: ReadonlyArray<string>,
): Partial<Record<string, string>> => {
  const values: Partial<Record<string, string>> = {};
  for (const name of names) {
    const start = output.indexOf(startMarker(name));
    if (start === -1) continue;
    const valueStart = start + startMarker(name).length;
    // The end marker is a framing line; the same text may appear inside the value.
    const endLine = new RegExp(`\\r?\\n${endMarker(name)}(?=\\r?\\n|$)`, "g");
    endLine.lastIndex = valueStart;
    const end = endLine.exec(output);
    if (end === null) continue;
    const value = output.slice(valueStart, end.index).replace(/^\r?\n/, "");
    if (value !== "") values[name] = value;
  }
  return values;
};

const readLoginShellOutput = Effect.fn("loginShellPath.readOutput")(
  function* (shell: string, command: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(shell, ["-ilc", command], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        // A profile that traps SIGTERM would otherwise hold the scope open past the timeout.
        forceKillAfter: Duration.seconds(1),
      }),
    );
    const [stdout, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
      { concurrency: 2 },
    );
    return { stdout, code: Number(code) };
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

/**
 * Puts the login shell's PATH before `env`'s own, and its `__MISE_DIFF` with it. On a timeout,
 * a failure, or no PATH, `env` is left alone and the daemon log says why.
 */
export const hydratePathFromLoginShell = Effect.fn("loginShellPath.hydrate")(function* (
  env: NodeJS.ProcessEnv,
  options: { readonly timeout?: Duration.Duration } = {},
) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin" && platform !== "linux") return;
  const shell = loginShell(platform, env, userLoginShell());
  if (shell === undefined) return;
  const timeout = options.timeout ?? LOGIN_SHELL_TIMEOUT;
  const unchanged = `the daemon keeps the PATH it started with: ${env["PATH"] ?? ""}`;

  const command = buildEnvironmentCaptureCommand(shell, NAMES, env["PATH"] ?? "");
  const run = yield* readLoginShellOutput(shell, command).pipe(
    Effect.timeoutOption(timeout),
    Effect.catch((error) =>
      Effect.logWarning(`Could not run login shell ${shell}: ${error.message}; ${unchanged}`).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  if (run === undefined) return;
  if (run._tag === "None") {
    return yield* Effect.logWarning(
      `Login shell ${shell} did not print its PATH within ${Duration.format(timeout)}; ${unchanged}`,
    );
  }
  if (run.value.code !== 0) {
    return yield* Effect.logWarning(
      `Login shell ${shell} exited with code ${run.value.code}; ${unchanged}`,
    );
  }
  const values = extractEnvironmentValues(run.value.stdout, NAMES);
  if (values.PATH === undefined) {
    return yield* Effect.logWarning(`Login shell ${shell} printed no PATH; ${unchanged}`);
  }
  const path = mergePathEntries(values.PATH, env["PATH"]);
  if (path !== undefined) env["PATH"] = path;
  if (values.__MISE_DIFF !== undefined) env["__MISE_DIFF"] = values.__MISE_DIFF;
  yield* Effect.logInfo(`PATH from login shell ${shell}: ${env["PATH"] ?? ""}`);
});
