/**
 * `pnpm sync:repos` (scripts/sync-reference-repos.sh) against a local upstream: it clones the
 * pinned commit read-only, without upstream's own `.repos/` or Claude instructions, does nothing
 * when rerun at the pin, and moves to a new pin.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the sync script and git on temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const SCRIPT = NodePath.resolve(import.meta.dirname, "..", "scripts", "sync-reference-repos.sh");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** This process's environment without GIT_* variables, which a hook may set. */
const baseEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

const git = (dir: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...baseEnv(),
      GIT_AUTHOR_NAME: "regent test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "regent test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();

/** A temporary upstream with two commits, and an empty directory for `.repos/`. */
const setup = () => {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-repos-"));
  cleanups.push(() => {
    NodeChildProcess.execFileSync("chmod", ["-R", "u+w", tmp]);
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  });
  const upstream = NodePath.join(tmp, "upstream");
  NodeFS.mkdirSync(upstream);
  git(upstream, ["init", "-q", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(upstream, "README.md"), "first\n");
  NodeFS.mkdirSync(NodePath.join(upstream, ".repos"));
  NodeFS.writeFileSync(NodePath.join(upstream, ".repos", "vendored.txt"), "vendored\n");
  NodeFS.writeFileSync(NodePath.join(upstream, "CLAUDE.md"), "@AGENTS.md\n");
  NodeFS.mkdirSync(NodePath.join(upstream, "app", ".claude"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(upstream, "app", "CLAUDE.md"), "app\n");
  NodeFS.writeFileSync(NodePath.join(upstream, "app", ".claude", "settings.json"), "{}\n");
  NodeFS.writeFileSync(NodePath.join(upstream, "app", "index.ts"), "\n");
  git(upstream, ["add", "."]);
  git(upstream, ["commit", "-q", "-m", "first"]);
  const first = git(upstream, ["rev-parse", "HEAD"]);
  NodeFS.writeFileSync(NodePath.join(upstream, "README.md"), "second\n");
  git(upstream, ["commit", "-q", "-am", "second"]);
  const second = git(upstream, ["rev-parse", "HEAD"]);
  const reposDir = NodePath.join(tmp, "repos");
  const sync = (commit: string) =>
    NodeChildProcess.execFileSync(SCRIPT, {
      encoding: "utf8",
      env: {
        ...baseEnv(),
        REPOS_DIR: reposDir,
        T3CODE_URL: `file://${upstream}`,
        T3CODE_COMMIT: commit,
      },
    });
  return { first, second, clone: NodePath.join(reposDir, "t3code"), sync };
};

describe("sync-reference-repos", () => {
  it("clones the pinned commit read-only, without .repos/, CLAUDE.md, or .claude/", () => {
    const { first, clone, sync } = setup();
    sync(first);
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(first);
    const readme = NodePath.join(clone, "README.md");
    expect(NodeFS.readFileSync(readme, "utf8")).toBe("first\n");
    expect(() => NodeFS.accessSync(readme, NodeFS.constants.W_OK)).toThrow();
    expect(NodeFS.existsSync(NodePath.join(clone, "app", "index.ts"))).toBe(true);
    for (const left of [".repos", "CLAUDE.md", "app/CLAUDE.md", "app/.claude"]) {
      expect(NodeFS.existsSync(NodePath.join(clone, left)), left).toBe(false);
    }
  });

  it("does nothing when rerun at the pin", () => {
    const { first, clone, sync } = setup();
    sync(first);
    const before = NodeFS.statSync(NodePath.join(clone, "README.md")).mtimeMs;
    expect(sync(first)).toMatch(/already at/);
    expect(NodeFS.statSync(NodePath.join(clone, "README.md")).mtimeMs).toBe(before);
  });

  it("moves an existing clone to a new pin", () => {
    const { first, second, clone, sync } = setup();
    sync(first);
    sync(second);
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(second);
    expect(NodeFS.readFileSync(NodePath.join(clone, "README.md"), "utf8")).toBe("second\n");
  });

  it("restores a clone that was edited", () => {
    const { first, clone, sync } = setup();
    sync(first);
    const readme = NodePath.join(clone, "README.md");
    NodeFS.chmodSync(readme, 0o644);
    NodeFS.writeFileSync(readme, "edited\n");
    NodeFS.writeFileSync(NodePath.join(clone, "stray.txt"), "stray\n");
    expect(sync(first)).not.toMatch(/already at/);
    expect(NodeFS.readFileSync(readme, "utf8")).toBe("first\n");
    expect(NodeFS.existsSync(NodePath.join(clone, "stray.txt"))).toBe(false);
  });
});
