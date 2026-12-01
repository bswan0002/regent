/**
 * The git the `wt` preset needs (#82). wt needs git 2.43 or newer, and Apple's `/usr/bin/git`
 * (2.39) fails with it, with an error that does not name git's version. `regent doctor` warns
 * about an old git when a Project uses the preset, and the preset's create command checks the git
 * first on its PATH before it runs wt, so either names the version and the fix.
 */
import * as Effect from "effect/Effect";
import { compareVersions, parseVersion } from "../version.ts";
import { run, WorkspaceCommandFailed } from "./git.ts";

const WT_MIN_GIT_VERSION = "2.43.0";

export const WT_GIT_FIX =
  "Put Homebrew's git first on PATH: `brew install git`, put `$(brew --prefix)/bin` before `/usr/bin` in PATH in your shell profile, then run `regent daemon stop` so the Daemon restarts with that PATH.";

/** Why `git` at `path` cannot run wt, or undefined when it can. */
export const describeWtGitProblem = (version: string, path: string): string | undefined =>
  compareVersions(version, WT_MIN_GIT_VERSION) < 0
    ? `git ${version} (${path}) is first on PATH, and wt needs git ${WT_MIN_GIT_VERSION.replace(/\.0$/, "")} or newer.`
    : undefined;

/**
 * Fails when the git first on `env`'s PATH is too old for wt. A missing git, or one whose version
 * cannot be read, is left for wt to report.
 */
export const requireWtGit = (options: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}) =>
  run(["sh", "-c", "command -v git && git --version"], {
    ...options,
    label: "git --version",
  }).pipe(
    Effect.option,
    Effect.flatMap((result) => {
      if (result._tag === "None") return Effect.void;
      const [path = "git", ...rest] = result.value.stdout.trim().split("\n");
      const version = parseVersion(rest.join("\n"));
      const problem = version === undefined ? undefined : describeWtGitProblem(version, path);
      return problem === undefined
        ? Effect.void
        : Effect.fail(
            new WorkspaceCommandFailed({
              detail: `The wt preset's create command did not run: ${problem} ${WT_GIT_FIX}`,
            }),
          );
    }),
  );
