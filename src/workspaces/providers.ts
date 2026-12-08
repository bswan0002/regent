/**
 * The workspace provider port (#44, "workspace providers"; ADR-0011): plan, `create`, `inspect`,
 * and `remove` an isolated workspace.
 *
 * - `shared` makes nothing: the child runs in its parent's workspace, and nothing is removed.
 * - `git-worktree` runs `git worktree add -b <branch> <path> <base>` per repo, or
 *   `git worktree add <path> <branch>` for a branch that exists. A single-repo
 *   project's workspace is a sibling of the repo, `<repo>/../<repo>.<branch-sanitized>`, so it
 *   stays inside folders Claude already trusts. A multi-repo project's is one sibling directory
 *   of the project root holding a worktree of each repo, all on the same branch.
 * - `command` runs the user's `create` with the `REGENT_WORKSPACE_*` environment. The command chooses
 *   the path and prints it as its last stdout line (the `wt` preset prints wt's JSON, whose
 *   `path` is read), and regent verifies that each repo has a git worktree on the branch there.
 *
 * Prior art, t3code at commit 73c1866: `TaskFolders.ts` (`freeBranchName`, which also treats a
 * name nested under or containing an existing branch as taken; `unadoptable`, the check that a
 * layout command's checkout is a linked worktree on the thread's branch; the per-project lock and
 * the 10-minute timeout on layout commands; removing what a failed creation made) and
 * `storageCleanup.ts` (inspect first, and never force a dirty checkout). Deviations:
 * - The `command` provider's command chooses the path (ADR-0011). t3code passes a root it chose.
 * - `inspect` is the same for every provider: it reads git, not the provider. "Merged" is
 *   Worktrunk's integration check (`integration.ts`), not t3code's merged-PR lookup.
 * - Branches start from the creator's workspace HEAD commit (or the project's `base`), not the
 *   repository's default branch, so a child sees its creator's committed work.
 * - Creation is idempotent per planned branch: a worktree already on it is adopted, so a
 *   creation the daemon restarted mid-way finishes instead of starting a second branch. An
 *   explicit `--branch` that linked worktrees already have plans to adopt them the same way (#756),
 *   held to `unadoptable`'s test: a linked worktree on the branch, never the main checkout.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Paths and the container directory of a multi-repo workspace.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Config from "../config/Config.ts";
import {
  commitOf,
  git,
  gitChange,
  gitRead,
  localBranches,
  occupied,
  parseWorktreeList,
  real,
  run,
  WorkspaceCommandFailed,
} from "./git.ts";
import { isIntegrated } from "./integration.ts";
import type { WorkspaceSettings } from "./workspaceConfig.ts";
import { requireWtGit } from "./wtGit.ts";

/** How long a workspace command or git run may take (#44: 10 minutes). */
export const WORKSPACE_TIMEOUT_MS = 600_000;

export interface CommandOptions {
  /** Defaults to `WORKSPACE_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Extra environment for the user's commands, under the `REGENT_*` variables. */
  readonly env?: Readonly<Record<string, string>>;
}

const BRANCH_NAME_ATTEMPTS = 50;

/** One repo's checkout in a workspace. */
export const Checkout = Schema.Struct({ repo: Schema.String, path: Schema.String });
export type Checkout = typeof Checkout.Type;

/** A Thread's `workspace_checkouts` column. */
export const decodeCheckouts = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Checkout)),
);

/** Everything `create` needs, fixed when the delegate commits so a re-run makes the same thing. */
export const WorkspacePlan = Schema.Struct({
  provider: Schema.Literals(["git-worktree", "command"]),
  projectRoot: Schema.String,
  repos: Schema.Array(Schema.String),
  /** Each repo's start commit, in `repos` order. */
  bases: Schema.Array(Schema.String),
  /** `REGENT_WORKSPACE_BASE`: the configured base ref, else the start commit(s). */
  base: Schema.String,
  branch: Schema.String,
  /**
   * The branch existed before this workspace, named by `--branch` (#750): it is checked out, never
   * made, and nothing Regent does deletes it. Absent on a plan from before #750.
   */
  branchExists: Schema.optionalKey(Schema.Boolean),
  /** The Thread's name. */
  thread: Schema.String,
  /** git-worktree's path; a suggestion the `command` provider's command may ignore. */
  suggestedPath: Schema.String,
  /** Where git-worktree puts each repo's checkout, in `repos` order. */
  checkoutPaths: Schema.Array(Schema.String),
  /**
   * Each repo's worktree on the branch existed before this workspace (#756): `create` adopts them,
   * and a failed creation leaves them. Once made, the workspace is like any other.
   */
  adopted: Schema.optionalKey(Schema.Boolean),
  create: Schema.optionalKey(Schema.String),
  preset: Schema.optionalKey(Schema.String),
});
export type WorkspacePlan = typeof WorkspacePlan.Type;

export interface Created {
  readonly path: string;
  readonly checkouts: ReadonlyArray<Checkout>;
}

/** `/` and other path separators become `-`, as wt's `sanitize` filter does. */
const sanitizeBranch = (branch: string) => branch.replace(/[/\\]/g, "-");

/** Git stores branches as files, so a name collides with one it nests under or contains. */
const collides = (existing: string, candidate: string) =>
  existing === candidate ||
  existing.startsWith(`${candidate}/`) ||
  candidate.startsWith(`${existing}/`);

const checkoutPathsFor = (projectRoot: string, repos: ReadonlyArray<string>, branch: string) => {
  const suffix = `.${sanitizeBranch(branch)}`;
  if (repos.length === 1) {
    const repo = repos[0]!;
    const path = NodePath.join(NodePath.dirname(repo), `${NodePath.basename(repo)}${suffix}`);
    return { path, checkoutPaths: [path] };
  }
  const path = NodePath.join(
    NodePath.dirname(projectRoot),
    `${NodePath.basename(projectRoot)}${suffix}`,
  );
  const used = new Set<string>();
  const checkoutPaths = repos.map((repo) => {
    const relative = NodePath.relative(projectRoot, repo);
    let name =
      relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative)
        ? relative
        : NodePath.basename(repo);
    while (used.has(name)) name = `${name}-${used.size}`;
    used.add(name);
    return NodePath.join(path, name);
  });
  return { path, checkoutPaths };
};

/**
 * Plans an isolated workspace: its branch; each repo's start commit; and its path. The branch is
 * the Thread's name, with `-2`, `-3`… on collision (#750), and the Thread takes the suffixed name
 * too (#780), so the plan's `thread` is the name the Thread gets. An explicit `branch` is never suffixed:
 * one that exists is checked out, or adopted where linked worktrees already have it (#756), and
 * refused when another Thread or a repo's main checkout holds it.
 * Synchronous git reads only, so a decider may call it.
 */
export const planWorkspace = (input: {
  readonly project: Config.Project;
  readonly settings: Exclude<WorkspaceSettings, { readonly provider: "shared" }>;
  readonly thread: string;
  /**
   * The name to try after `thread` collides (#780), for `attempt` 2 and up: `thread-<attempt>` by
   * default. A generated name such as `worker-3` passes the next counter instead.
   */
  readonly nameAt?: (attempt: number) => string;
  /** Names a suffixed Thread may not take: live Threads' in its project, and this command's others. */
  readonly takenNames?: (name: string) => boolean;
  /** The branch asked for with `--branch`, when it differs from the Thread's name. */
  readonly branch?: string | undefined;
  /** The creator's checkout of each repo, in `project.repos` order: its HEAD is the base. */
  readonly creatorCheckouts: ReadonlyArray<string>;
  /** Branches other Threads' workspaces hold, which git may not show yet. */
  readonly claimedBranches: ReadonlyArray<string>;
}): { readonly plan: WorkspacePlan } | { readonly problem: string } => {
  const { project, settings } = input;
  const repos = project.repos;
  const bases: Array<string> = [];
  for (const [index, repo] of repos.entries()) {
    if (gitRead(repo, ["rev-parse", "--git-dir"]) === undefined) {
      return {
        problem: `${repo} is not a git repository, so it cannot get an isolated workspace. Use isolation shared, or set workspace_provider = "shared" in ${project.file}.`,
      };
    }
    const from = settings.base === undefined ? (input.creatorCheckouts[index] ?? repo) : repo;
    const ref = settings.base ?? "HEAD";
    const commit = commitOf(from, ref);
    if (commit === undefined) {
      return {
        problem:
          settings.base === undefined
            ? `${from} has no commit to start an isolated workspace from. Commit something first.`
            : `The workspace base "${settings.base}" names no commit in ${repo}.`,
      };
    }
    bases.push(commit);
  }
  const branchNames = repos.map(localBranches);
  const planFor = (
    branch: string,
    branchExists: boolean,
    thread: string = input.thread,
  ): WorkspacePlan => {
    const { path, checkoutPaths } = checkoutPathsFor(project.root, repos, branch);
    return {
      provider: settings.provider,
      projectRoot: project.root,
      repos,
      bases,
      base: settings.base ?? bases.join("\n"),
      branch,
      ...(branchExists ? { branchExists: true } : {}),
      thread,
      suggestedPath: path,
      checkoutPaths,
      ...(settings.provider === "command"
        ? {
            create: settings.create,
            ...(settings.preset === undefined ? {} : { preset: settings.preset }),
          }
        : {}),
    };
  };
  if (input.branch !== undefined)
    return planExplicitBranch(input, input.branch, branchNames, planFor);
  const stem = input.thread;
  const nameAt = input.nameAt ?? ((attempt: number) => `${stem}-${attempt}`);
  // A name a live Thread has costs no attempt, so a generated name always reaches a free one.
  for (let attempt = 1, tries = 0; tries < BRANCH_NAME_ATTEMPTS; attempt++) {
    // The Thread's own name was checked free when it was planned; a suffixed one is checked here.
    const branch = attempt === 1 ? stem : nameAt(attempt);
    if (attempt > 1 && input.takenNames?.(branch) === true) continue;
    tries++;
    const taken =
      branchNames.some((names) => names.some((existing) => collides(existing, branch))) ||
      input.claimedBranches.some((existing) => collides(existing, branch));
    if (taken) continue;
    const plan = planFor(branch, false, /* thread: */ branch);
    if (settings.provider === "git-worktree" && occupied(plan.suggestedPath)) continue;
    return { plan };
  }
  return {
    problem: `No name based on "${stem}" is free as both a Thread name and a branch in every repo.`,
  };
};

/**
 * The plan for an explicit `--branch` (#750): checked out when it exists in a repo, made where it
 * does not, and never suffixed, so a branch that is taken is refused. A branch every repo already
 * has checked out in a linked worktree is adopted (#756): the workspace is those worktrees, and
 * `create` finds them made, as it does a creation the daemon restarted mid-way.
 */
const planExplicitBranch = (
  input: {
    readonly project: Config.Project;
    readonly settings: Exclude<WorkspaceSettings, { readonly provider: "shared" }>;
    readonly claimedBranches: ReadonlyArray<string>;
  },
  branch: string,
  branchNames: ReadonlyArray<ReadonlyArray<string>>,
  planFor: (branch: string, branchExists: boolean) => WorkspacePlan,
): { readonly plan: WorkspacePlan } | { readonly problem: string } => {
  const { project } = input;
  if (input.claimedBranches.includes(branch)) {
    return { problem: `Branch ${branch} is another Thread's workspace branch.` };
  }
  const exists = branchNames.some((names) => names.includes(branch));
  const holders: Array<{ readonly repo: string; readonly path: string } | undefined> = [];
  for (const [index, repo] of project.repos.entries()) {
    const names = branchNames[index]!;
    if (names.includes(branch)) {
      const entries = parseWorktreeList(gitRead(repo, ["worktree", "list", "--porcelain"]) ?? "");
      const at = entries.findIndex((entry) => entry.branch === branch);
      const holder = entries[at];
      if (holder !== undefined && (at === 0 || real(holder.path) === real(repo))) {
        return {
          problem: `Branch ${branch} is checked out in ${holder.path}, the main checkout of ${repo}, which Regent never takes as a workspace. Switch it to another branch first, or ask for another branch.`,
        };
      }
      if (holder !== undefined && !NodeFS.existsSync(holder.path)) {
        return {
          problem: `Branch ${branch} is checked out in the worktree at ${holder.path}, which is missing. Run git worktree prune in ${repo}, or put it back.`,
        };
      }
      holders.push(holder === undefined ? undefined : { repo, path: holder.path });
      continue;
    }
    holders.push(undefined);
    const nested = names.find((existing) => collides(existing, branch));
    if (nested !== undefined) {
      return {
        problem: `Branch ${branch} cannot be made in ${repo}: git cannot hold it beside branch ${nested}.`,
      };
    }
  }
  const held = holders.filter((holder) => holder !== undefined);
  if (held.length === project.repos.length) {
    const paths = held.map((holder) => holder.path);
    const container = paths.length === 1 ? paths[0]! : commonParent(paths);
    // Archiving removes a multi-repo workspace's directory, so it must hold only the worktrees.
    if (paths.length > 1 && !holdsOnly(container, paths)) {
      return {
        problem: `Branch ${branch} is checked out in ${paths.join(", ")}, but ${container}, the directory that holds them, holds more, so it cannot be one workspace. Move the worktrees into a directory of their own, or ask for another branch.`,
      };
    }
    return {
      plan: {
        ...planFor(branch, true),
        suggestedPath: container,
        checkoutPaths: paths,
        adopted: true,
      },
    };
  }
  if (held.length > 0) {
    const missing = project.repos.filter((_, index) => holders[index] === undefined);
    return {
      problem: `Branch ${branch} is checked out in ${held.map((holder) => holder.path).join(", ")}, but not in ${missing.join(", ")}, so there is no whole workspace to adopt. Check it out in a worktree of each repo, or ask for another branch.`,
    };
  }
  const plan = planFor(branch, exists);
  if (input.settings.provider === "git-worktree" && occupied(plan.suggestedPath)) {
    return {
      problem: `${plan.suggestedPath} already exists, so branch ${branch} has no path free.`,
    };
  }
  return { plan };
};

/**
 * Why a workspace branch cannot be renamed to `to` (#780), or undefined when it can: `to` is taken,
 * or cannot sit beside a branch, in one of `repos`. The branch being renamed, `from`, does not count.
 */
export const branchRenameProblem = (
  repos: ReadonlyArray<string>,
  from: string,
  to: string,
): string | undefined => {
  for (const repo of repos) {
    const clash = localBranches(repo).find(
      (existing) => existing !== from && collides(existing, to),
    );
    if (clash === undefined) continue;
    return clash === to
      ? `Branch ${to} already exists in ${repo}.`
      : `Branch ${to} cannot be made in ${repo}: git cannot hold it beside branch ${clash}.`;
  }
  return undefined;
};

/** The repos among `repos` where `branch` has an upstream: it was pushed or set to track one. */
export const reposWithUpstream = (repos: ReadonlyArray<string>, branch: string) =>
  repos.filter(
    (repo) =>
      (gitRead(repo, ["for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`]) ?? "") !==
      "",
  );

/**
 * Renames a workspace's branch in each repo (#780), as `git branch -m`, which moves every worktree
 * on it too. Synchronous, so `regent rename` renames it before it records the name: a repo that
 * refuses puts back the repos renamed before it, and the failure says why. Undefined on success.
 */
export const renameBranch = (
  repos: ReadonlyArray<string>,
  from: string,
  to: string,
): string | undefined => {
  const done: Array<string> = [];
  for (const repo of repos) {
    const failed = gitChange(repo, ["branch", "-m", from, to]);
    if (failed === undefined) {
      done.push(repo);
      continue;
    }
    for (const renamed of done) gitChange(renamed, ["branch", "-m", to, from]);
    return `git could not rename branch ${from} to ${to} in ${repo}: ${failed}`;
  }
  return undefined;
};

/** Each repo's worktree on `branch`, or undefined where it has none. */
const worktreesOn = (repos: ReadonlyArray<string>, branch: string, timeoutMs: number) =>
  Effect.forEach(repos, (repo) =>
    git(repo, ["worktree", "list", "--porcelain"], timeoutMs).pipe(
      Effect.map(({ stdout }) =>
        parseWorktreeList(stdout).find(
          (entry) => entry.branch === branch && real(entry.path) !== real(repo),
        ),
      ),
    ),
  );

const isWithin = (root: string, path: string) => {
  const relative = NodePath.relative(real(root), real(path));
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
};

/** The `REGENT_WORKSPACE_*` environment of a create run. */
const createEnv = (plan: WorkspacePlan): Record<string, string> => ({
  REGENT_PROJECT_ROOT: plan.projectRoot,
  REGENT_WORKSPACE_BRANCH: plan.branch,
  REGENT_WORKSPACE_BRANCH_EXISTS: plan.branchExists === true ? "1" : "",
  REGENT_WORKSPACE_BASE: plan.base,
  REGENT_WORKSPACE_REPOS: plan.repos.join("\n"),
  REGENT_WORKSPACE_THREAD: plan.thread,
  REGENT_WORKSPACE_SUGGESTED_PATH: plan.suggestedPath,
});

/** The environment every command on a made workspace gets: `remove`, and `restore`. */
const workspaceEnv = (workspace: {
  readonly projectRoot: string;
  readonly path: string;
  readonly branch: string;
  readonly repos: ReadonlyArray<string>;
}): Record<string, string> => ({
  REGENT_PROJECT_ROOT: workspace.projectRoot,
  REGENT_WORKSPACE_PATH: workspace.path,
  REGENT_WORKSPACE_BRANCH: workspace.branch,
  REGENT_WORKSPACE_REPOS: workspace.repos.join("\n"),
});

/** The path a create command printed: its last non-empty stdout line, or wt's JSON `path`. */
const printedPath = (stdout: string, plan: WorkspacePlan): string | undefined => {
  const last = stdout
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "");
  if (last === undefined) return undefined;
  if (plan.preset === "wt") {
    try {
      const parsed = JSON.parse(last) as { readonly path?: unknown };
      return typeof parsed.path === "string" ? parsed.path : undefined;
    } catch {
      return undefined;
    }
  }
  return NodePath.resolve(plan.projectRoot, last);
};

/** Removes worktrees on the branch and the branch itself: a failed creation's leftovers. */
const rollBack = Effect.fn("providers.rollBack")(function* (
  plan: WorkspacePlan,
  timeoutMs: number,
) {
  const found = yield* worktreesOn(plan.repos, plan.branch, timeoutMs).pipe(
    Effect.orElseSucceed(() => [] as ReadonlyArray<undefined>),
  );
  for (const [index, repo] of plan.repos.entries()) {
    const entry = found[index];
    if (entry !== undefined && plan.adopted !== true) {
      yield* git(repo, ["worktree", "remove", "--force", entry.path], timeoutMs).pipe(
        Effect.ignore,
      );
    }
    // Only a branch still at its start commit is one this creation made and nothing used. A
    // branch that existed before (#750) is never this creation's.
    const tip = gitRead(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${plan.branch}`]);
    if (plan.branchExists !== true && tip !== undefined && tip === plan.bases[index]) {
      yield* git(repo, ["branch", "-D", plan.branch], timeoutMs).pipe(Effect.ignore);
    }
    yield* git(repo, ["worktree", "prune"], timeoutMs).pipe(Effect.ignore);
  }
  if (plan.provider === "git-worktree" && plan.repos.length > 1 && plan.adopted !== true) {
    yield* Effect.sync(() => {
      try {
        NodeFS.rmdirSync(plan.suggestedPath);
      } catch {
        // Not empty or already gone: leave it.
      }
    });
  }
});

const createWithGit = Effect.fn("providers.createWithGit")(function* (
  plan: WorkspacePlan,
  timeoutMs: number,
) {
  const existing = yield* worktreesOn(plan.repos, plan.branch, timeoutMs);
  if (plan.repos.length > 1) {
    yield* Effect.sync(() => NodeFS.mkdirSync(plan.suggestedPath, { recursive: true }));
  }
  for (const [index, repo] of plan.repos.entries()) {
    const path = plan.checkoutPaths[index]!;
    const entry = existing[index];
    if (entry !== undefined) {
      if (real(entry.path) === real(path)) continue;
      return yield* new WorkspaceCommandFailed({
        detail: `${repo} already has a worktree on ${plan.branch}, at ${entry.path}.`,
      });
    }
    const branchExists =
      gitRead(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${plan.branch}`]) !==
      undefined;
    yield* git(
      repo,
      branchExists
        ? ["worktree", "add", path, plan.branch]
        : ["worktree", "add", "-b", plan.branch, path, plan.bases[index]!],
      timeoutMs,
    );
  }
  return {
    path: plan.suggestedPath,
    checkouts: plan.repos.map((repo, index) => ({
      repo,
      path: plan.checkoutPaths[index]!,
    })),
  } satisfies Created;
});

/** What a create command left, checked as t3code's `unadoptable` does: a worktree on the branch per repo. */
const verifyCommandResult = Effect.fn("providers.verifyCommandResult")(function* (
  plan: WorkspacePlan,
  path: string,
  timeoutMs: number,
) {
  if (!NodeFS.existsSync(path)) {
    return yield* new WorkspaceCommandFailed({
      detail: `The workspace create command printed ${path}, which does not exist.`,
    });
  }
  const found = yield* worktreesOn(plan.repos, plan.branch, timeoutMs);
  const checkouts: Array<Checkout> = [];
  for (const [index, repo] of plan.repos.entries()) {
    const entry = found[index];
    if (entry === undefined || !isWithin(path, entry.path)) {
      return yield* new WorkspaceCommandFailed({
        detail: `The workspace create command printed ${path}, but ${repo} has no git worktree on ${plan.branch} there.`,
      });
    }
    if (plan.repos.length === 1 && real(entry.path) !== real(path)) {
      return yield* new WorkspaceCommandFailed({
        detail: `The workspace create command printed ${path}, but ${repo}'s worktree on ${plan.branch} is ${entry.path}.`,
      });
    }
    checkouts.push({ repo, path: entry.path });
  }
  return { path: real(path), checkouts } satisfies Created;
});

const createWithCommand = Effect.fn("providers.createWithCommand")(function* (
  plan: WorkspacePlan,
  timeoutMs: number,
  env: Readonly<Record<string, string>>,
) {
  // A daemon restart mid-creation re-runs this: adopt what the first run made.
  const existing = yield* worktreesOn(plan.repos, plan.branch, timeoutMs);
  if (existing.every((entry) => entry !== undefined)) {
    const paths = existing.map((entry) => entry!.path);
    const path = paths.length === 1 ? paths[0]! : commonParent(paths);
    return yield* verifyCommandResult(plan, path, timeoutMs);
  }
  const runEnv = { ...env, ...createEnv(plan) };
  if (plan.preset === "wt") yield* requireWtGit({ cwd: plan.projectRoot, env: runEnv, timeoutMs });
  const { stdout } = yield* run(["sh", "-c", plan.create!], {
    cwd: plan.projectRoot,
    env: runEnv,
    timeoutMs,
    label:
      plan.preset === undefined
        ? "The workspace create command"
        : `The ${plan.preset} preset's create command`,
  });
  const path = printedPath(stdout, plan);
  if (path === undefined) {
    return yield* new WorkspaceCommandFailed({
      detail:
        plan.preset === "wt"
          ? "wt printed no JSON with the workspace path."
          : "The workspace create command printed nothing; it must print the workspace path as its last line of stdout.",
    });
  }
  return yield* verifyCommandResult(plan, path, timeoutMs);
});

/** Whether every entry of `directory` is one of `paths`. */
const holdsOnly = (directory: string, paths: ReadonlyArray<string>) => {
  const wanted = new Set(paths.map(real));
  try {
    return NodeFS.readdirSync(directory).every((entry) =>
      wanted.has(real(NodePath.join(directory, entry))),
    );
  } catch {
    return false;
  }
};

const commonParent = (paths: ReadonlyArray<string>) => {
  let parent = NodePath.dirname(paths[0]!);
  while (!paths.every((path) => isWithin(parent, path))) parent = NodePath.dirname(parent);
  return parent;
};

/** Creates the planned workspace. On failure it removes what it made and fails with why. */
export const createWorkspace = (
  plan: WorkspacePlan,
  options: CommandOptions = {},
): Effect.Effect<Created, WorkspaceCommandFailed> => {
  const timeoutMs = options.timeoutMs ?? WORKSPACE_TIMEOUT_MS;
  return (
    plan.provider === "git-worktree"
      ? createWithGit(plan, timeoutMs)
      : createWithCommand(plan, timeoutMs, options.env ?? {})
  ).pipe(Effect.tapError(() => rollBack(plan, timeoutMs)));
};

/**
 * The linked worktree of one of `repos` that holds `cwd`, when it is not one of the repos (#756):
 * its top directory, and its branch unless HEAD is detached.
 */
export const linkedWorktreeAt = (
  repos: ReadonlyArray<string>,
  cwd: string,
): { readonly path: string; readonly branch: string | undefined } | undefined => {
  const top = gitRead(cwd, ["rev-parse", "--show-toplevel"]);
  if (top === undefined || repos.some((repo) => real(repo) === real(top))) return undefined;
  if (!repos.some((repo) => isCheckoutOf(repo, top))) return undefined;
  return { path: top, branch: gitRead(top, ["symbolic-ref", "--quiet", "--short", "HEAD"]) };
};

/** Whether `path` is a checkout of `repo`: a worktree that shares its git directory. */
export const isCheckoutOf = (repo: string, path: string): boolean => {
  const common = (dir: string) =>
    gitRead(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const theirs = common(path);
  return theirs !== undefined && real(theirs) === real(common(repo) ?? repo);
};

/**
 * Makes a removed workspace again for `regent unarchive` (#566): each missing checkout becomes a
 * git worktree on the workspace's branch at its recorded path, whatever the provider, so the
 * Thread's harness session, which Claude keys by directory, resumes there. A branch deleted since
 * is made again from the repo's HEAD. Then the `command` provider's `restore` runs in it (#584),
 * the wt preset's runs wt's creation hooks; if it fails, the checkouts that were missing go again.
 *
 * t3code's `recreateMissingWorktree` (`workspace/restoreMissingWorktree.ts:157-194`, commit
 * 73c1866) prunes, then adds a worktree for the branch at the thread's path. Deviations:
 * - It restores on the thread's next turn; regent on unarchive, so the unarchive reports a failure.
 * - The `command` provider's `create` does not run again: it may choose another path, where the
 *   session would not resume, and the branch exists. Its `restore` does the setup instead.
 * - Only this workspace's stale registrations go, not every missing one `git worktree prune`
 *   drops (Worktrunk warns of the same, `src/git/repository/worktrees.rs:289-303`), as
 *   `removeWorkspace` does.
 * - A deleted branch comes back from HEAD, not from a remote branch: regent deletes a branch only
 *   once it is merged, so HEAD holds its work, or when the user discarded it.
 */
export const restoreWorkspace = Effect.fn("providers.restoreWorkspace")(function* (input: {
  readonly path: string;
  readonly branch: string;
  readonly checkouts: ReadonlyArray<Checkout>;
  /**
   * The checkout paths the unarchive found missing: what a failed `restore` takes back. A restore
   * the daemon replays after a restart finds them made, so it cannot tell from disk.
   */
  readonly missing: ReadonlyArray<string>;
  /** The provider's settings now; only the `command` provider's `restore` runs. */
  readonly settings?: WorkspaceSettings;
  readonly projectRoot: string;
  readonly thread: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}) {
  const timeoutMs = input.timeoutMs ?? WORKSPACE_TIMEOUT_MS;
  const repos = input.checkouts.map((checkout) => checkout.repo);
  const unregister = (repo: string, path: string) =>
    git(repo, ["worktree", "remove", "--force", path], timeoutMs).pipe(Effect.ignore);
  for (const { repo, path } of input.checkouts) {
    if (!NodeFS.existsSync(path)) yield* unregister(repo, path);
  }
  const existing = yield* worktreesOn(repos, input.branch, timeoutMs);
  if (input.checkouts.length > 1) {
    yield* Effect.try({
      try: () => NodeFS.mkdirSync(input.path, { recursive: true }),
      catch: (error) =>
        new WorkspaceCommandFailed({ detail: `Could not make ${input.path}: ${String(error)}` }),
    });
  }
  for (const [index, { repo, path }] of input.checkouts.entries()) {
    const entry = existing[index];
    if (entry !== undefined && NodeFS.existsSync(entry.path)) {
      if (real(entry.path) === real(path)) continue;
      return yield* new WorkspaceCommandFailed({
        detail: `${repo} already has a worktree on ${input.branch}, at ${entry.path}.`,
      });
    }
    if (entry !== undefined) yield* unregister(repo, entry.path);
    const branchExists =
      gitRead(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${input.branch}`]) !==
      undefined;
    yield* git(
      repo,
      branchExists
        ? ["worktree", "add", path, input.branch]
        : ["worktree", "add", "-b", input.branch, path, "HEAD"],
      timeoutMs,
    );
  }
  const { settings } = input;
  // Runs even when every checkout was already there: a replayed restore may have made them.
  if (settings?.provider === "command" && settings.restore !== undefined) {
    const made = input.checkouts.filter((checkout) => input.missing.includes(checkout.path));
    yield* run(["sh", "-c", settings.restore], {
      cwd: input.path,
      env: {
        ...input.env,
        ...workspaceEnv({ ...input, repos }),
        REGENT_WORKSPACE_THREAD: input.thread,
      },
      timeoutMs,
      label:
        settings.preset === undefined
          ? "The workspace restore command"
          : `The ${settings.preset} preset's restore command`,
    }).pipe(
      // A retry finds every checkout on disk and would not restore: take back what this made.
      Effect.tapError(() =>
        Effect.forEach(made, (checkout) => unregister(checkout.repo, checkout.path)),
      ),
    );
  }
  return { path: input.path, checkouts: input.checkouts } satisfies Created;
});

/** A repo whose workspace branch was found merged, and the tip that was (#752). */
export interface MergedBranch {
  readonly repo: string;
  readonly tip: string;
}

/** What `inspect` reports about a workspace (#44). */
export interface Inspection {
  /** No uncommitted or untracked changes in any checkout. */
  readonly clean: boolean;
  /** Each checkout's changed files, as `git status --porcelain` lists them. */
  readonly dirtyFiles: ReadonlyArray<string>;
  /** Each repo whose branch is integrated into a merge target, with the tip found integrated. */
  readonly merged: ReadonlyArray<MergedBranch>;
  /** In every repo, the branch's tip is merged or on a remote-tracking branch. */
  readonly branchPushed: boolean;
  /** The checkouts that still exist. */
  readonly checkouts: ReadonlyArray<Checkout>;
}

/**
 * Inspects a workspace's checkouts. A branch counts as merged when it is integrated
 * (`integration.ts`) into one of `mergeTargets` in that repo (refs or paths of checkouts whose
 * HEAD counts), and as pushed when some remote-tracking branch contains its tip.
 */
export const inspectWorkspace = Effect.fn("providers.inspectWorkspace")(function* (input: {
  readonly checkouts: ReadonlyArray<Checkout>;
  readonly branch: string;
  /** Per repo: refs, or checkout directories whose HEAD is a target. */
  readonly mergeTargets: (repo: string) => ReadonlyArray<string>;
  readonly timeoutMs?: number;
}) {
  const timeoutMs = input.timeoutMs ?? WORKSPACE_TIMEOUT_MS;
  const dirtyFiles: Array<string> = [];
  let pushed = true;
  const merged: Array<MergedBranch> = [];
  const present: Array<Checkout> = [];
  for (const checkout of input.checkouts) {
    if (NodeFS.existsSync(checkout.path)) {
      present.push(checkout);
      const status = yield* git(
        checkout.path,
        ["status", "--porcelain", "--untracked-files=all"],
        timeoutMs,
      );
      for (const line of status.stdout.split("\n")) {
        if (line.trim() !== "") dirtyFiles.push(NodePath.join(checkout.path, line.slice(3)));
      }
    }
    const tip = gitRead(checkout.repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${input.branch}`,
    ]);
    if (tip === undefined) continue;
    // A branch named as its own merge target, such as a base that `--branch` checked out, would
    // count as merged into itself.
    const own = (target: string) =>
      target === input.branch || target === `refs/heads/${input.branch}`;
    const targets = input.mergeTargets(checkout.repo).flatMap((target) => {
      if (own(target)) return [];
      const commit = NodePath.isAbsolute(target)
        ? NodeFS.existsSync(target)
          ? commitOf(target, "HEAD")
          : undefined
        : commitOf(checkout.repo, target);
      return commit === undefined ? [] : [commit];
    });
    const isMerged = targets.some((target) => isIntegrated(checkout.repo, tip, target));
    const isPushed =
      (gitRead(checkout.repo, [
        "for-each-ref",
        "--count=1",
        "--contains",
        tip,
        "--format=%(refname)",
        "refs/remotes",
      ]) ?? "") !== "";
    if (isMerged) merged.push({ repo: checkout.repo, tip });
    if (!isMerged && !isPushed) pushed = false;
  }
  return {
    clean: dirtyFiles.length === 0,
    dirtyFiles,
    merged,
    branchPushed: pushed,
    checkouts: present,
  } satisfies Inspection;
});

/** Finds a workspace's checkouts by its branch, for one whose creation never recorded them. */
export const discoverCheckouts = (
  repos: ReadonlyArray<string>,
  branch: string,
  timeoutMs: number = WORKSPACE_TIMEOUT_MS,
) =>
  worktreesOn(repos, branch, timeoutMs).pipe(
    Effect.map((found) =>
      repos.flatMap((repo, index) => {
        const entry = found[index];
        return entry === undefined ? [] : [{ repo, path: entry.path }];
      }),
    ),
  );

/** Whether any of a workspace's checkouts is still on disk. */
export const anyOnDisk = (checkouts: ReadonlyArray<Checkout>) =>
  checkouts.some((checkout) => NodeFS.existsSync(checkout.path));

export interface RemoveInput {
  readonly settings: WorkspaceSettings;
  readonly projectRoot: string;
  readonly path: string;
  readonly branch: string;
  /** Its recorded checkouts, including any already gone from disk. */
  readonly checkouts: ReadonlyArray<Checkout>;
  /** Remove a dirty checkout: the user's `--force`. It never deletes a branch. */
  readonly force: boolean;
  /** The branches that go with the workspace: each repo's, at the tip found merged (#752). */
  readonly deleteBranches: ReadonlyArray<MergedBranch>;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}

const removeWithCommand = Effect.fn("providers.removeWithCommand")(function* (
  settings: Extract<WorkspaceSettings, { readonly provider: "command" }>,
  input: RemoveInput,
  timeoutMs: number,
) {
  const command =
    input.force && settings.forceRemove !== undefined ? settings.forceRemove : settings.remove;
  yield* run(["sh", "-c", command], {
    cwd: input.projectRoot,
    env: {
      ...input.env,
      ...workspaceEnv({
        ...input,
        repos: input.checkouts.map((checkout) => checkout.repo),
      }),
      REGENT_WORKSPACE_FORCE: input.force ? "1" : "",
    },
    timeoutMs,
    label:
      settings.preset === undefined
        ? "The workspace remove command"
        : `The ${settings.preset} preset's remove command`,
  });
  const left = input.checkouts.filter((checkout) => NodeFS.existsSync(checkout.path));
  if (left.length > 0) {
    return yield* new WorkspaceCommandFailed({
      detail: `The workspace remove command left ${left.map((checkout) => checkout.path).join(", ")}.`,
    });
  }
});

/**
 * Removes a workspace, and its branch in each repo of `deleteBranches` still at the tip found merged. Without `force`, git (or the user's command)
 * refuses a dirty checkout, and the failure says why. With no checkout left on disk, the `command`
 * provider's remove does not run (#510): the wt preset's fails on a branch that is gone too.
 */
export const removeWorkspace = Effect.fn("providers.removeWorkspace")(function* (
  input: RemoveInput,
) {
  const timeoutMs = input.timeoutMs ?? WORKSPACE_TIMEOUT_MS;
  const { settings } = input;
  if (settings.provider === "shared") return;
  if (settings.provider === "command") {
    if (anyOnDisk(input.checkouts)) {
      yield* removeWithCommand(settings, input, timeoutMs);
    }
  } else {
    for (const checkout of input.checkouts) {
      if (!NodeFS.existsSync(checkout.path)) continue;
      yield* git(
        checkout.repo,
        ["worktree", "remove", ...(input.force ? ["--force"] : []), checkout.path],
        timeoutMs,
      );
    }
    if (input.checkouts.length > 1 || real(input.path) !== real(input.checkouts[0]?.path ?? "")) {
      yield* Effect.sync(() => {
        try {
          if (input.force) NodeFS.rmSync(input.path, { recursive: true, force: true });
          else NodeFS.rmdirSync(input.path);
        } catch {
          // Already gone, or holds something regent did not put there: leave it.
        }
      });
    }
  }
  for (const checkout of input.checkouts) {
    // Unregisters just this checkout, where `git worktree prune` would also drop every other
    // checkout of the repo whose directory is missing for now, such as on an unmounted volume.
    if (!NodeFS.existsSync(checkout.path)) {
      yield* git(checkout.repo, ["worktree", "remove", "--force", checkout.path], timeoutMs).pipe(
        Effect.ignore,
      );
    }
    const merged = input.deleteBranches.find((branch) => branch.repo === checkout.repo);
    if (merged === undefined) continue;
    // A branch that moved since it was found merged, such as by a remove hook, may not be now.
    const tip = gitRead(checkout.repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${input.branch}`,
    ]);
    if (tip === merged.tip) yield* git(checkout.repo, ["branch", "-D", input.branch], timeoutMs);
  }
});
