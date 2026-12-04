/**
 * Whether a branch is integrated into a merge target: merging it would not change the target, so
 * a squash-merged branch counts though its tip is never an ancestor (#509).
 *
 * Prior art: Worktrunk's integration check at commit 00913fa, `IntegrationReason` in
 * `src/git/mod.rs` and its probes in `src/git/repository/integration.rs`, which `wt remove` runs
 * before deleting a branch. Same probes in the same order, cheapest first. Any probe that fails
 * rather than answering, such as `merge-tree --write-tree` on git before 2.38, means not
 * integrated, so the branch is kept. Deviations: no cache, and with several merge bases (a
 * criss-cross history) only the merge simulation decides, since one base's diff can mislead.
 */
import { gitProbe, gitRead } from "./git.ts";

/** Worktrunk's `PATCH_ID_SCAN_MAX_COMMITS`. */
const PATCH_ID_SCAN_MAX_COMMITS = 500;

/** `diff-tree` that shows submodule changes whatever `submodule.<name>.ignore` says. */
const DIFF_TREE = ["diff-tree", "--ignore-submodules=none"];

/** A yes-or-no probe's answer, from exit 0 or 1; undefined when git failed instead. */
const answer = (repo: string, args: ReadonlyArray<string>) => {
  const result = gitProbe(repo, args);
  return result?.status === 0 ? true : result?.status === 1 ? false : undefined;
};

/** Raw stdout of a `git` that exited 0, else undefined. */
const output = (repo: string, args: ReadonlyArray<string>, input?: Uint8Array) => {
  const result = gitProbe(repo, args, input);
  return result?.status === 0 ? result.stdout : undefined;
};

/** The patch-ids of `diff`'s patches, first on each line. Patches stay bytes until hashed. */
const patchIds = (repo: string, diff: Uint8Array | undefined) => {
  const ids = diff === undefined ? undefined : output(repo, ["patch-id", "--verbatim"], diff);
  return (ids?.toString("utf8") ?? "")
    .split("\n")
    .map((line) => line.split(" ")[0] ?? "")
    .filter((id) => id !== "");
};

/** Whether one commit in `mergeBase..target` makes the whole of `tip`'s change since `mergeBase`. */
const patchIdMatch = (repo: string, tip: string, target: string, mergeBase: string) => {
  const count = Number(gitRead(repo, ["rev-list", "--count", `${mergeBase}..${target}`]));
  if (!(count <= PATCH_ID_SCAN_MAX_COMMITS)) return false;
  const [branchPatchId] = patchIds(
    repo,
    output(repo, [...DIFF_TREE, "--patch", mergeBase, tip, "--"]),
  );
  if (branchPatchId === undefined) return false;
  const commits = output(repo, ["rev-list", `${mergeBase}..${target}`]);
  if (commits === undefined) return false;
  return patchIds(repo, output(repo, [...DIFF_TREE, "--stdin", "--patch"], commits)).includes(
    branchPatchId,
  );
};

/** Whether merging commit `tip` into commit `target` in `repo` would change nothing. */
export const isIntegrated = (repo: string, tip: string, target: string): boolean => {
  if (tip === target) return true;
  const ancestor = answer(repo, ["merge-base", "--is-ancestor", tip, target]);
  if (ancestor !== false) return ancestor === true;
  // None for unrelated histories: everything on the branch is its own.
  const bases = (gitRead(repo, ["merge-base", "--all", target, tip]) ?? "")
    .split("\n")
    .filter((base) => base !== "");
  const [mergeBase] = bases;
  if (mergeBase === undefined) return false;
  const single = bases.length === 1;
  if (single) {
    // Exit 0: the branch adds nothing since its merge base.
    const unchanged = answer(repo, [...DIFF_TREE, "--quiet", mergeBase, tip, "--"]);
    if (unchanged !== false) return unchanged === true;
  }
  const targetTree = gitRead(repo, ["rev-parse", "--verify", "--quiet", `${target}^{tree}`]);
  if (targetTree === undefined) return false;
  if (gitRead(repo, ["rev-parse", "--verify", "--quiet", `${tip}^{tree}`]) === targetTree) {
    return true;
  }
  // Exit 0 prints the merged tree first; exit 1 is a conflict, as the inputs are commits.
  const merged = gitProbe(repo, ["merge-tree", "--write-tree", target, tip]);
  if (merged?.status === 0) return merged.stdout.toString("utf8").split("\n")[0] === targetTree;
  return merged?.status === 1 && single && patchIdMatch(repo, tip, target, mergeBase);
};
