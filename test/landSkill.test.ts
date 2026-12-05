/**
 * The land skill's script (#564): its exit contract, run against a fake `gh` first on PATH. The
 * fake plays back one `gh pr view` JSON per read (the last one repeats), applies the script's
 * `--jq` filter with jq as gh does, and records every command it gets. Tests check what a caller
 * sees: the exit code, the output, and the `gh` commands issued. Prior art: the `#!/bin/sh` stubs
 * in test/rexLayout.test.ts and test/batchWorkspaces.test.ts.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a fake gh and runs the script as a process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const LAND = NodePath.join(import.meta.dirname, "..", ".agents", "skills", "land", "land.sh");

interface Check {
  readonly name: string;
  readonly status?: "QUEUED" | "IN_PROGRESS" | "COMPLETED";
  readonly conclusion?: "SUCCESS" | "FAILURE" | "SKIPPED" | "CANCELLED" | "";
}

/** A `gh pr view --json` result for PR 42, its checks all CheckRuns. */
const view = (
  state: "OPEN" | "MERGED" | "CLOSED",
  checks: ReadonlyArray<Check>,
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" = "MERGEABLE",
) => ({
  state,
  mergeable,
  headRefOid: "head0000",
  mergeCommit: state === "MERGED" ? { oid: "merge1111" } : null,
  statusCheckRollup: checks.map((check) => ({
    __typename: "CheckRun",
    name: check.name,
    status: check.status ?? "COMPLETED",
    conclusion: check.conclusion ?? "SUCCESS",
    detailsUrl: `https://github.com/o/r/actions/runs/1/job/${encodeURIComponent(check.name)}`,
  })),
});

const green = view("OPEN", [{ name: "Check" }, { name: "Plugin", conclusion: "SKIPPED" }]);
const pending = view("OPEN", [
  { name: "Check", status: "IN_PROGRESS", conclusion: "" },
  { name: "Lint" },
]);
const merged = view("MERGED", [{ name: "Check" }]);

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** A workflow run on the head commit, as `gh run list --json status,workflowName` gives it. */
interface Run {
  readonly workflowName: string;
  readonly status: "queued" | "in_progress" | "completed";
}
const ciDone: ReadonlyArray<Run> = [{ workflowName: "CI", status: "completed" }];

/** A `gh pr view` that fails, as gh does when GitHub is unreachable. */
const unreachable = "unreachable";
/** A `gh` call that does not answer for 60s, as gh does when GitHub hangs, and ignores TERM. */
const hang = "hang";
const hangs = "trap '' TERM; exec sleep 60";

/**
 * Run land.sh on PR 42 against a fake gh. Each `gh pr view` answers with the next of `views`,
 * each `gh run list` with the next of `runs` (the last of each repeats), and each `gh pr merge`
 * with `merge`'s exit code and stderr.
 */
const land = (
  views: ReadonlyArray<object | typeof unreachable | typeof hang>,
  options: {
    readonly runs?: ReadonlyArray<ReadonlyArray<Run>>;
    readonly merge?: { readonly code: number; readonly stderr: string } | typeof hang;
    readonly wait?: number;
    readonly ghTimeout?: number;
    readonly args?: ReadonlyArray<string>;
  } = {},
) => {
  const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-land-"));
  dirs.push(bin);
  const runs = options.runs ?? [ciDone];
  const write = (name: string, answers: ReadonlyArray<object | string>) =>
    answers.forEach((answer, i) =>
      NodeFS.writeFileSync(
        NodePath.join(bin, `${name}.${i + 1}.json`),
        answer === unreachable ? "" : answer === hang ? hang : JSON.stringify(answer),
      ),
    );
  write("view", views);
  write("runs", runs);
  const merge = options.merge ?? { code: 0, stderr: "" };
  NodeFS.writeFileSync(NodePath.join(bin, "merge.err"), merge === hang ? "" : merge.stderr);
  NodeFS.writeFileSync(
    NodePath.join(bin, "gh"),
    [
      "#!/bin/sh",
      'dir=$(dirname "$0")',
      'printf "%s\\n" "$*" >> "$dir/calls"',
      "# answer <name> <count> <args>: the next of name's answers, through --jq as gh applies it.",
      "answer() {",
      "  name=$1; count=$2; shift 2",
      '  n=$(($(cat "$dir/$name.n" 2>/dev/null || echo 0) + 1)); echo "$n" > "$dir/$name.n"',
      '  [ "$n" -le "$count" ] || n=$count',
      '  file="$dir/$name.$n.json"',
      '  [ -s "$file" ] || { echo "HTTP 502: Bad Gateway" >&2; exit 1; }',
      `  [ "$(cat "$file")" = hang ] && { ${hangs}; }`,
      '  while [ $# -gt 0 ]; do [ "$1" = --jq ] && exec jq -r "$2" "$file"; shift; done',
      '  cat "$file"',
      "}",
      'case "$1 $2" in',
      `"pr view") answer view ${views.length} "$@" ;;`,
      `"run list") answer runs ${runs.length} "$@" ;;`,
      merge === hang
        ? `"pr merge") ${hangs} ;;`
        : `"pr merge") cat "$dir/merge.err" >&2; exit ${merge.code} ;;`,
      '*) echo "fake gh: unexpected $*" >&2; exit 99 ;;',
      "esac",
    ].join("\n"),
    { mode: 0o755 },
  );
  const run = NodeChildProcess.spawnSync("sh", [LAND, ...(options.args ?? []), "42"], {
    encoding: "utf8",
    // A hung gh sleeps 60s; land.sh must end on its own (a hang test's LAND_GH_TIMEOUT is 1s, then
    // 2s to KILL) before this kills it, which reads as a null exit code.
    timeout: 8_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      LAND_WAIT: String(options.wait ?? 0),
      LAND_POLL: "0",
      LAND_GH_TIMEOUT: String(options.ghTimeout ?? 5),
    },
  });
  const calls = NodeFS.existsSync(NodePath.join(bin, "calls"))
    ? NodeFS.readFileSync(NodePath.join(bin, "calls"), "utf8").trim().split("\n")
    : [];
  return {
    code: run.status,
    out: run.stdout + run.stderr,
    merges: calls.filter((call) => call.startsWith("pr merge")),
  };
};

describe("land.sh", () => {
  it("merges a green PR with a squash, never deleting the branch, and prints the merge commit", () => {
    const result = land([green, merged]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("merged #42 merge1111");
    expect(result.merges).toEqual(["pr merge 42 --squash --match-head-commit head0000"]);
  });

  it("with --no-merge, exits 0 at green, printing the head, and merges nothing", () => {
    const result = land([green], { args: ["--no-merge"] });
    expect(result.code).toBe(0);
    expect(result.out).toContain("green #42 head0000");
    expect(result.merges).toEqual([]);
  });

  it("with --no-merge, keeps waiting while a workflow run on the head is unfinished", () => {
    const result = land([green], {
      args: ["--no-merge"],
      runs: [[{ workflowName: "CI", status: "in_progress" }]],
    });
    expect(result.code).toBe(75);
    expect(result.merges).toEqual([]);
  });

  it("names each failed check and its log URL, exits 1, and merges nothing", () => {
    const red = view("OPEN", [
      { name: "Check", conclusion: "FAILURE" },
      { name: "Test (2/4)", conclusion: "CANCELLED" },
      { name: "Lint" },
    ]);
    const result = land([red]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("Check  https://github.com/o/r/actions/runs/1/job/Check");
    expect(result.out).toContain(
      "Test (2/4)  https://github.com/o/r/actions/runs/1/job/Test%20(2%2F4)",
    );
    expect(result.out).not.toContain("Lint");
    expect(result.merges).toEqual([]);
  });

  it("exits 3 on a conflict with its base, and merges nothing", () => {
    const result = land([view("OPEN", [{ name: "Check" }], "CONFLICTING")]);
    expect(result.code).toBe(3);
    expect(result.out).toContain("conflict");
    expect(result.merges).toEqual([]);
  });

  it("exits 4 on a PR closed without merging", () => {
    const result = land([view("CLOSED", [{ name: "Check" }])]);
    expect(result.code).toBe(4);
    expect(result.merges).toEqual([]);
  });

  it("exits 75, naming the running checks, when they are still pending as its wait runs out", () => {
    const result = land([pending]);
    expect(result.code).toBe(75);
    expect(result.out).toContain("Check");
    expect(result.merges).toEqual([]);
  });

  it("waits while checks are pending or mergeability is unknown, and merges once all pass", () => {
    const unknown = view("OPEN", [{ name: "Check" }], "UNKNOWN");
    const result = land([pending, unknown, green, merged], { wait: 60 });
    expect(result.code).toBe(0);
    expect(result.merges).toHaveLength(1);
  });

  it("keeps waiting while a workflow run on the head is unfinished, though every check reads green", () => {
    const result = land([green], { runs: [[{ workflowName: "CI", status: "in_progress" }]] });
    expect(result.code).toBe(75);
    expect(result.out).toContain("CI");
    expect(result.merges).toEqual([]);
  });

  it("merges once the head's workflow runs finish", () => {
    const result = land([green, green, merged], {
      runs: [[{ workflowName: "CI", status: "in_progress" }], ciDone],
      wait: 60,
    });
    expect(result.code).toBe(0);
    expect(result.merges).toHaveLength(1);
  });

  it("exits 2 with gh's reason when it cannot read the PR", () => {
    const result = land([unreachable]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("HTTP 502");
  });

  it("exits 75 within its budget when a gh read hangs", () => {
    const result = land([hang], { ghTimeout: 1 });
    expect(result.code).toBe(75);
    expect(result.out).toContain("gh did not answer");
  });

  it("exits 75 within its budget when the merge hangs", () => {
    // A wait leaves the merge its full LAND_GH_TIMEOUT, so the hung merge is called, not skipped.
    const result = land([green], { merge: hang, wait: 60, ghTimeout: 1 });
    expect(result.code).toBe(75);
    expect(result.out).toContain("gh did not answer in time merging");
    expect(result.merges).toHaveLength(1);
  });

  it("keeps both reasons when gh refuses the merge and the read-back fails", () => {
    const result = land([green, unreachable], {
      merge: { code: 1, stderr: "Base branch was modified." },
    });
    expect(result.code).toBe(2);
    expect(result.out).toContain("Base branch was modified.");
    expect(result.out).toContain("HTTP 502");
  });

  it("keeps waiting while a PR has no checks yet", () => {
    const result = land([view("OPEN", [])]);
    expect(result.code).toBe(75);
    expect(result.merges).toEqual([]);
  });

  it("exits non-zero with gh's reason when gh refuses the merge", () => {
    const result = land([green, green], {
      merge: { code: 1, stderr: "Head branch was modified. Review and try the merge again." },
    });
    expect(result.code).toBe(2);
    expect(result.out).toContain("Head branch was modified");
  });

  it("exits non-zero when gh accepts the merge but the PR does not read back MERGED", () => {
    const result = land([green, green]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("reads OPEN, not MERGED");
  });

  it("exits 0 when the merge is refused because the PR had already merged", () => {
    const result = land([green, merged], {
      merge: { code: 1, stderr: "Pull request #42 was already merged" },
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("merged #42 merge1111");
  });

  it("exits 0 on a PR that already merged, issuing no merge", () => {
    const result = land([merged]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("merged #42 merge1111");
    expect(result.merges).toEqual([]);
  });
});
