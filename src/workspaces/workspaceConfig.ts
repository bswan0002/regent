/**
 * A project's workspace settings: the user's project file, then the project root's `.regent.toml` for
 * the keys the user left unset (#44, "workspace providers"; ADR-0011).
 *
 * A `.regent.toml` may choose the provider, the preset, the branch prefix, and the base. It may
 * never define `create`, `remove`, `restore`, or any other command: those live only in the user's config
 * directory, so cloning a repo can never make regent run its code. A command key there is a
 * config error, as is any unknown key. t3code reads its `worktreeLayout` commands from the
 * project's own `t3.json` and gates them on approval; regent deviates (ADR-0011).
 *
 * Read on every use, like the rest of the config. A problem here refuses only what needs the
 * workspace settings (an isolated delegate), not the project.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Config is read synchronously on every use by plain functions, outside Effect.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Config from "../config/Config.ts";

const REPO_FILE = ".regent.toml";

/** The default branch prefix: branches are `regent/<thread-name>`. */
export const DEFAULT_BRANCH_PREFIX = "regent";

/**
 * The commands the `wt` preset runs (#44): wt chooses the path from the user's own template.
 * Remove names the worktree by path, so a checkout whose branch was deleted is still removed
 * (#510). Forced, it leaves out `--force-delete`, which would delete whatever branch is checked
 * out there: Regent deletes the workspace's own branch itself. Restore runs, in the workspace
 * `regent unarchive` made again with git (#584), the hooks `wt switch --create` runs for a new
 * worktree: pre-start, which blocks, then post-start, which wt runs in the background. The switch
 * hooks do not run: nothing switches. Worktrunk suggests the same `wt hook pre-start`, in the
 * worktree, to finish a failed `wt switch --create` (`switch.rs`, `pre_start_retry_command`).
 * Deviation: it passes the switch's `base` and `base_worktree_path`; regent no longer knows them,
 * so a hook sees the restored worktree as both, as a manual `wt hook` does.
 */
const WT_PRESET = {
  create:
    'wt switch --create "$REGENT_WORKSPACE_BRANCH" --base "$REGENT_WORKSPACE_BASE" --no-cd --yes --format json',
  remove: 'wt remove "$REGENT_WORKSPACE_PATH" --foreground --yes',
  forceRemove: 'wt remove "$REGENT_WORKSPACE_PATH" --foreground --yes --force',
  restore: "wt hook pre-start --yes && wt hook post-start --yes",
} as const;

export type WorkspaceSettings =
  | { readonly provider: "shared" }
  | {
      readonly provider: "git-worktree";
      readonly branchPrefix: string;
      readonly base: string | undefined;
    }
  | {
      readonly provider: "command";
      readonly preset: Config.WorkspacePreset | undefined;
      readonly create: string;
      readonly remove: string;
      /** What `regent workspace rm --force` runs; `remove` with REGENT_WORKSPACE_FORCE=1 when unset. */
      readonly forceRemove: string | undefined;
      /** What runs in a workspace `regent unarchive` made again (#584); nothing when unset. */
      readonly restore: string | undefined;
      readonly branchPrefix: string;
      readonly base: string | undefined;
    };

const COMMAND_KEYS = new Set(["create", "remove", "restore"]);

/** A `[hooks]` table in a repo's `.regent.toml`: never read, always an error (ADR-0011, ADR-0015). */
const hooksProblem = (file: string): Config.ConfigProblem => ({
  file,
  key: "hooks",
  problem: `a repo's ${REPO_FILE} cannot define hooks, so cloning a repo, or an agent editing one, never makes Regent run its code (ADR-0011). Put [hooks] in your project file instead.`,
});

/** The problem a `[hooks]` table in the project root's `.regent.toml` raises, if it has one. */
export const repoHooksProblem = (root: string): Config.ConfigProblem | undefined => {
  const file = NodePath.join(root, REPO_FILE);
  if (!NodeFS.existsSync(file)) return undefined;
  const parsed = Config.readToml(file);
  return parsed.ok && Object.hasOwn(parsed.value as object, "hooks")
    ? hooksProblem(file)
    : undefined;
};

/** The repo file's keys, or a problem. Absent file: no keys. */
const readRepoFile = (
  root: string,
): { readonly keys: Config.WorkspaceKeys } | { readonly problem: Config.ConfigProblem } => {
  const file = NodePath.join(root, REPO_FILE);
  if (!NodeFS.existsSync(file)) return { keys: {} };
  const parsed = Config.readToml(file);
  if (!parsed.ok) return { problem: parsed.problem };
  // Name a command key for what it is before the generic unknown-key error.
  const table = (parsed.value as { workspace?: unknown }).workspace;
  const values = parsed.value as Record<string, unknown>;
  if (Object.hasOwn(values, "hooks")) return { problem: hooksProblem(file) };
  const commandKey =
    Object.keys(values).find((key) => COMMAND_KEYS.has(key)) ??
    (table !== null && typeof table === "object"
      ? Object.keys(table).find((key) => COMMAND_KEYS.has(key))
      : undefined);
  if (commandKey !== undefined) {
    const key = commandKey in values ? commandKey : `workspace.${commandKey}`;
    return {
      problem: {
        file,
        key,
        problem: `a repo's ${REPO_FILE} cannot define workspace commands, so cloning a repo never makes Regent run its code. Put create, remove, and restore in your project file instead.`,
      },
    };
  }
  const decoded = Config.decode(Config.RepoFile, file, parsed.value);
  if (!decoded.ok) return { problem: decoded.problem };
  const value = decoded.value;
  return {
    keys: {
      ...(value.workspace_provider === undefined ? {} : { provider: value.workspace_provider }),
      ...(value.workspace?.preset === undefined ? {} : { preset: value.workspace.preset }),
      ...(value.workspace?.branch_prefix === undefined
        ? {}
        : { branchPrefix: value.workspace.branch_prefix }),
      ...(value.workspace?.base === undefined ? {} : { base: value.workspace.base }),
    },
  };
};

/**
 * The project's workspace settings, or a problem as "file: key: problem". The user's project file wins
 * key by key over the repo file. With nothing set, the provider is `git-worktree`.
 */
export const resolveWorkspaceSettings = (
  project: Config.Project,
): { readonly settings: WorkspaceSettings } | { readonly problem: string } => {
  const repo = readRepoFile(project.root);
  if ("problem" in repo) return { problem: Config.formatProblem(repo.problem) };
  const human = project.workspace;
  const humanCommands =
    human.create !== undefined || human.remove !== undefined || human.restore !== undefined;
  // The user's commands or preset choose `command` unless they name another provider.
  const humanImpliesCommand =
    human.provider === undefined && (human.preset !== undefined || humanCommands);
  const provider =
    human.provider ??
    (humanImpliesCommand ? "command" : undefined) ??
    repo.keys.provider ??
    (repo.keys.preset !== undefined ? "command" : "git-worktree");
  const preset = human.preset ?? (human.create === undefined ? repo.keys.preset : undefined);
  const branchPrefix = human.branchPrefix ?? repo.keys.branchPrefix ?? DEFAULT_BRANCH_PREFIX;
  const base = human.base ?? repo.keys.base;
  const fileProblem = (key: string, problem: string) => ({
    problem: Config.formatProblem({ file: project.file, key, problem }),
  });
  switch (provider) {
    case "shared":
      return { settings: { provider } };
    case "git-worktree":
      if (humanCommands) {
        return fileProblem(
          "workspace",
          'create, remove, and restore are for workspace_provider = "command"; git-worktree runs git itself',
        );
      }
      return { settings: { provider, branchPrefix, base } };
    case "command": {
      if (preset !== undefined) {
        if (humanCommands) {
          return fileProblem(
            "workspace",
            `set preset or your own commands, not both: the ${preset} preset defines create, remove, and restore`,
          );
        }
        if (project.repos.length !== 1) {
          return fileProblem(
            "workspace.preset",
            `the ${preset} preset supports single-repo projects only, and this one has ${project.repos.length} repos. Write create and remove commands instead`,
          );
        }
        return { settings: { provider, preset, ...WT_PRESET, branchPrefix, base } };
      }
      if (human.create === undefined || human.remove === undefined) {
        return fileProblem(
          "workspace",
          `workspace_provider = "command" needs both create and remove in your project file, or preset = "wt"`,
        );
      }
      return {
        settings: {
          provider,
          preset: undefined,
          create: human.create,
          remove: human.remove,
          forceRemove: undefined,
          restore: human.restore,
          branchPrefix,
          base,
        },
      };
    }
  }
};
