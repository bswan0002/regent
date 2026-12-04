/**
 * The git the `wt` preset needs (#82). wt needs git 2.43 or newer, and Apple's `/usr/bin/git`
 * (2.39) fails with it, with an error that does not name git's version. `regent doctor` warns
 * about an old git when a project uses the preset, and the preset's create command checks the git
 * first on its PATH before it runs wt, so either names the version and the fix.
 *
 * t3code has no counterpart: it runs its own git and has no wt preset. The version check follows
 * its CLI probes, as `src/doctor/doctor.ts` describes.
 */
import * as Effect from "effect/Effect";
import type * as Config from "../config/Config.ts";
import { compareVersions, parseVersion } from "../version.ts";
import { run, WorkspaceCommandFailed } from "./git.ts";
import { resolveWorkspaceSettings } from "./workspaceConfig.ts";

const WT_MIN_GIT_VERSION = "2.43";

export const WT_GIT_FIX =
  "Put Homebrew's git first on PATH: `brew install git`, put `$(brew --prefix)/bin` before `/usr/bin` in PATH in your shell profile, then run `regent daemon stop` so the next daemon reads that PATH.";

/** Whether the project's workspaces come from the wt preset. A settings problem counts as no. */
export const usesWtPreset = (project: Config.Project): boolean => {
  const resolved = resolveWorkspaceSettings(project);
  return (
    "settings" in resolved &&
    resolved.settings.provider === "command" &&
    resolved.settings.preset === "wt"
  );
};

/** Why `git` at `path`, first on `onPath` ("PATH" by default), cannot run wt, or undefined when it can. */
export const describeWtGitProblem = (git: {
  readonly version: string;
  readonly path: string;
  readonly onPath?: string;
}): string | undefined =>
  compareVersions(git.version, WT_MIN_GIT_VERSION) < 0
    ? `git ${git.version} (${git.path}) is first on ${git.onPath ?? "PATH"}, and wt needs git ${WT_MIN_GIT_VERSION} or newer.`
    : undefined;

/**
 * Fails when the git first on `env`'s PATH is too old for wt. A missing git, or one whose version
 * cannot be read, is left for wt to report.
 */
export const requireWtGit = Effect.fn("wtGit.requireWtGit")(function* (options: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}) {
  const result = yield* run(["sh", "-c", "command -v git && git --version"], {
    ...options,
    label: "git --version",
  }).pipe(Effect.option);
  if (result._tag === "None") return;
  const [path = "git", ...rest] = result.value.stdout.trim().split("\n");
  const version = parseVersion(rest.join("\n"));
  const problem = version === undefined ? undefined : describeWtGitProblem({ version, path });
  if (problem !== undefined) {
    return yield* new WorkspaceCommandFailed({
      detail: `The wt preset's create command did not run: ${problem} ${WT_GIT_FIX}`,
    });
  }
});
