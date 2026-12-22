/**
 * Declaring a project from the CLI (#478): which directory `regent project add` and `regent init`
 * take, whether it can be a new project, and the minimal file they write. Everything else in a
 * project file stays hand-edited.
 *
 * Follows t3code's `project add <path>` (`apps/server/src/cli/project.ts`), which refuses a second
 * project for the same root. Deviations: a project here is a file the user owns, not a database
 * row, so the command writes that file and prints its path; and the root defaults to the cwd's
 * repository, a linked worktree's main checkout, since worktrees already map to their repo's
 * project (ADR-0016).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads and writes small config files synchronously, as Config.ts does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Toml from "smol-toml";
import type { PermissionMode } from "../threads/vocabulary.ts";
import { NAME_PATTERN } from "../threads/vocabulary.ts";
import * as Effect from "effect/Effect";
import { gitExit } from "../workspaces/git.ts";
import { contains, type LoadedConfig, realDirectory } from "./Config.ts";

/** The directory a project would take, found from the cwd. */
export interface DetectedRoot {
  readonly dir: string;
  /** The linked worktree the cwd is in, when `dir` is that worktree's main checkout instead. */
  readonly worktree?: string;
}

/**
 * The git toplevel of `cwd`, or a linked worktree's main checkout (the parent of its common git
 * directory), or `cwd` itself outside git.
 */
export const detectRoot = Effect.fn("projectFile.detectRoot")(function* (
  cwd: string,
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<DetectedRoot> {
  // A disconnected shell must interrupt even a slow git before a project file is written.
  const git = (args: ReadonlyArray<string>) =>
    gitExit(cwd, args, 30_000, env).pipe(
      Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout.trim() : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  const toplevel = yield* git(["rev-parse", "--show-toplevel"]);
  if (toplevel === undefined || toplevel === "") return { dir: realDirectory(cwd) ?? cwd };
  const gitDir = yield* git(["rev-parse", "--path-format=absolute", "--git-dir"]);
  const common = yield* git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const real = (path: string) => realDirectory(path) ?? path;
  // A bare repository's common directory is no checkout, so its worktree stays the root.
  if (
    gitDir !== undefined &&
    common !== undefined &&
    real(gitDir) !== real(common) &&
    NodePath.basename(common) === ".git"
  ) {
    return { dir: real(NodePath.dirname(common)), worktree: real(toplevel) };
  }
  return { dir: real(toplevel) };
});

/** `path` with the home directory written `~`, as a project file and `regent project list` show it. */
export const tildeForm = (path: string, home: string): string => {
  for (const base of new Set([realDirectory(home) ?? home, home])) {
    if (path === base) return "~";
    if (contains(base, path)) return `~/${NodePath.relative(base, path)}`;
  }
  return path;
};

/** A directory typed by the user: `~` expanded, relative to `cwd`, symlinks resolved, or undefined. */
export const typedDirectory = (typed: string, cwd: string, home: string): string | undefined => {
  const expanded =
    typed === "~" || typed.startsWith("~/") ? NodePath.join(home, typed.slice(1)) : typed;
  return realDirectory(NodePath.resolve(cwd, expanded));
};

/** The project, enabled or disabled, whose root or one of whose repos is exactly `root`. */
export const projectWithRoot = (config: LoadedConfig, root: string): string | undefined =>
  config.projects.find((project) => project.root === root || project.repos.includes(root))?.name ??
  config.projectProblems.find((problem) => problem.root === root)?.project;

export const projectFilePath = (configDir: string, name: string): string =>
  NodePath.join(configDir, "projects", `${name}.toml`);

/** Why `name` cannot be a new project's name, or undefined when it can. */
export const projectNameProblem = (config: LoadedConfig, name: string): string | undefined => {
  if (!NAME_PATTERN.test(name)) {
    return `"${name}" is not a valid project name. Use up to 64 letters, digits, ".", "_", and "-", starting with a letter or digit, and pass it with --name.`;
  }
  const file = projectFilePath(config.configDir, name);
  return NodeFS.existsSync(file) ? `Project ${name} already exists: ${file}.` : undefined;
};

/** Why `root` (a real path) cannot be a new project's root, or undefined when it can. */
export const rootProblem = (
  config: LoadedConfig,
  root: string,
  home: string,
): string | undefined => {
  if (root === NodePath.parse(root).root || root === (realDirectory(home) ?? home)) {
    return `${root} cannot be a project's root: every directory below it that no other project claims would join that project.`;
  }
  const owner = projectWithRoot(config, root);
  return owner === undefined ? undefined : `${root} is already project ${owner}.`;
};

/**
 * One line for each project that nests with `root`: which project a Thread started there
 * belongs to, since the deepest root wins.
 */
export const nestingNotes = (config: LoadedConfig, name: string, root: string): Array<string> => {
  const claims = [
    ...config.projects.map((project) => ({ name: project.name, root: project.root })),
    ...config.projectProblems.flatMap((problem) =>
      problem.root === undefined ? [] : [{ name: problem.project, root: problem.root }],
    ),
  ];
  const notes: Array<string> = [];
  for (const claim of claims.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (contains(claim.root, root)) {
      notes.push(
        `${root} is inside project ${claim.name}; Threads started there now belong to ${name}, since the deepest root wins.`,
      );
    } else if (contains(root, claim.root)) {
      notes.push(
        `Project ${claim.name} (${claim.root}) is inside ${root}; Threads started there still belong to ${claim.name}, since the deepest root wins.`,
      );
    }
  }
  return notes;
};

/** The `[defaults]` a new project file holds: only the keys given. */
export interface ProjectDefaults {
  readonly harness?: string;
  readonly model?: string;
  readonly permission_mode?: PermissionMode;
}

/** Writes `projects/<name>.toml` with `root`, in `~/` form under home, and any defaults; returns its path. */
export const writeProjectFile = (
  configDir: string,
  home: string,
  project: { readonly name: string; readonly root: string; readonly defaults: ProjectDefaults },
): string => {
  const file = projectFilePath(configDir, project.name);
  const defaults = Object.fromEntries(
    Object.entries(project.defaults).filter(([, value]) => value !== undefined),
  );
  const text = Toml.stringify({
    root: tildeForm(project.root, home),
    ...(Object.keys(defaults).length === 0 ? {} : { defaults }),
  });
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  // `wx`: a file another process wrote since the name check is kept, never overwritten.
  NodeFS.writeFileSync(file, `${text.trimEnd()}\n`, { flag: "wx" });
  return file;
};
