/**
 * Whether a branch is integrated into a merge target: merging it would not change the target.
 * Archive deletes a branch only when it is (#509), so a branch squash-merged by a forge counts,
 * though its tip is never an ancestor of the target.
 *
 * Prior art, Worktrunk at commit 00913fa: `IntegrationReason` (`src/git/mod.rs`) and its probes
 * (`compute_integration_lazy`, `src/git/repository/integration.rs`), which `wt remove` runs before
 * it deletes a branch. The checks run cheapest first, as there:
 *
 * 1. Same commit as the target.
 * 2. Ancestor of the target.
 * 3. No added changes: the branch's tree equals its merge base's.
 * 4. Trees match: the branch's tree equals the target's.
 * 5. Merge adds nothing: `git merge-tree --write-tree` of the two gives the target's tree. This
 *    catches a squash merge after the target moved on with other files.
 * 6. Patch-id match, only when the merge-tree simulation conflicts (the target changed the same
 *    lines again): the branch's whole diff since the merge base has the patch-id of one commit
 *    on the target, the squash commit. At most 500 target commits are scanned.
 *
 * Every probe that fails, as `merge-tree --write-tree` does on git older than 2.38, counts as
 * not integrated, so the branch is kept. Deviations: no cache, since archive asks once per
 * branch and target, and no upstream of the target is consulted; Regent's merge targets are
 * the caller's.
 */
import { gitOutput, gitRead } from "./git.ts";

/** Worktrunk's `PATCH_ID_SCAN_MAX_COMMITS`. */
const PATCH_ID_SCAN_MAX_COMMITS = 500;

/** `diff-tree` that shows submodule changes whatever `submodule.<name>.ignore` says. */
const DIFF_TREE = ["diff-tree", "--ignore-submodules=none"];

/** `git patch-id --verbatim` of `diff`'s patches, as "<patch-id> <commit>" lines. */
const patchIds = (repo: string, diff: string | undefined) =>
  diff === undefined ? undefined : gitOutput(repo, ["patch-id", "--verbatim"], diff);

/** Whether some commit in `mergeBase..target` makes `tip`'s whole change since `mergeBase`. */
const patchIdMatch = (repo: string, tip: string, target: string, mergeBase: string) => {
  const count = Number(gitRead(repo, ["rev-list", "--count", `${mergeBase}..${target}`]));
  if (!(count <= PATCH_ID_SCAN_MAX_COMMITS)) return false;
  const branchId = patchIds(repo, gitOutput(repo, [...DIFF_TREE, "--patch", mergeBase, tip, "--"]))
    ?.trim()
    .split(" ")[0];
  if (branchId === undefined || branchId === "") return false;
  const commits = gitOutput(repo, ["rev-list", `${mergeBase}..${target}`]);
  if (commits === undefined) return false;
  const targetIds = patchIds(repo, gitOutput(repo, [...DIFF_TREE, "--stdin", "--patch"], commits));
  return (targetIds ?? "").split("\n").some((line) => line.split(" ")[0] === branchId);
};

/** Whether merging commit `tip` into commit `target` in `repo` would change nothing. */
export const isIntegrated = (repo: string, tip: string, target: string): boolean => {
  if (tip === target) return true;
  if (gitRead(repo, ["merge-base", "--is-ancestor", tip, target]) !== undefined) return true;
  const mergeBase = gitRead(repo, ["merge-base", target, tip]);
  // Unrelated histories: everything on the branch is its own.
  if (mergeBase === undefined || mergeBase === "") return false;
  // `diff-tree --quiet` exits 0 only when the trees are the same.
  if (gitRead(repo, [...DIFF_TREE, "--quiet", mergeBase, tip, "--"]) !== undefined) return true;
  const targetTree = gitRead(repo, ["rev-parse", "--verify", "--quiet", `${target}^{tree}`]);
  if (targetTree === undefined) return false;
  if (gitRead(repo, ["rev-parse", "--verify", "--quiet", `${tip}^{tree}`]) === targetTree) {
    return true;
  }
  // Exit 0 prints the merged tree first; exit 1 is a conflict (or bad input, or an old git).
  const merged = gitRead(repo, ["merge-tree", "--write-tree", target, tip]);
  if (merged !== undefined) return merged.split("\n")[0] === targetTree;
  return patchIdMatch(repo, tip, target, mergeBase);
};
