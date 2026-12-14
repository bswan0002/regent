/**
 * `vp run sync:repos` (scripts/sync-reference-repos.sh) against a local upstream, for each reference
 * repo: it clones the pinned commit read-only, without upstream's Claude instructions or the large
 * directories the script leaves out, does nothing when rerun at the pin, and moves to a new pin.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the sync script and git on temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const SCRIPT = NodePath.resolve(import.meta.dirname, "..", "scripts", "sync-reference-repos.sh");

const REPOS = [
  {
    id: "t3code",
    envPrefix: "T3CODE",
    leftOut: [".repos", "CLAUDE.md", ".claude", "app/CLAUDE.md", "app/.claude"],
  },
  {
    id: "worktrunk",
    envPrefix: "WORKTRUNK",
    leftOut: ["CLAUDE.md", ".claude", "app/CLAUDE.md", "app/.claude"],
  },
  {
    id: "opencode",
    envPrefix: "OPENCODE",
    leftOut: [
      "packages/desktop",
      "services/site",
      "CLAUDE.md",
      ".claude",
      "app/CLAUDE.md",
      "app/.claude",
    ],
  },
] as const;
type Repo = (typeof REPOS)[number];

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

/** A temporary upstream with two commits, which every reference repo clones, and an empty `.repos/`. */
const setup = (repo: Repo) => {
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
  for (const dir of ["packages/desktop", "services/site"]) {
    NodeFS.mkdirSync(NodePath.join(upstream, dir), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(upstream, dir, "index.ts"), "\n");
  }
  NodeFS.writeFileSync(NodePath.join(upstream, "CLAUDE.md"), "@AGENTS.md\n");
  NodeFS.mkdirSync(NodePath.join(upstream, ".claude"));
  NodeFS.writeFileSync(NodePath.join(upstream, ".claude", "settings.json"), "{}\n");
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
        ...Object.fromEntries(
          REPOS.flatMap(({ id, envPrefix }) => [
            [`${envPrefix}_URL`, `file://${upstream}`],
            [`${envPrefix}_COMMIT`, id === repo.id ? commit : first],
          ]),
        ),
      },
    });
  return { first, second, clone: NodePath.join(reposDir, repo.id), sync };
};

describe.each(REPOS)("sync-reference-repos: $id", (repo) => {
  it(`clones the pinned commit read-only, without ${repo.leftOut.join(", ")}`, () => {
    const { first, clone, sync } = setup(repo);
    sync(first);
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(first);
    const readme = NodePath.join(clone, "README.md");
    expect(NodeFS.readFileSync(readme, "utf8")).toBe("first\n");
    expect(() => NodeFS.accessSync(readme, NodeFS.constants.W_OK)).toThrow();
    expect(NodeFS.existsSync(NodePath.join(clone, "app", "index.ts"))).toBe(true);
    for (const left of repo.leftOut) {
      expect(NodeFS.existsSync(NodePath.join(clone, left)), left).toBe(false);
    }
  });

  it("does nothing when rerun at the pin", () => {
    const { first, clone, sync } = setup(repo);
    sync(first);
    const before = NodeFS.statSync(NodePath.join(clone, "README.md")).mtimeMs;
    expect(sync(first)).toContain(`${repo.id} is already at`);
    expect(NodeFS.statSync(NodePath.join(clone, "README.md")).mtimeMs).toBe(before);
  });

  it("moves an existing clone to a new pin", () => {
    const { first, second, clone, sync } = setup(repo);
    sync(first);
    sync(second);
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(second);
    expect(NodeFS.readFileSync(NodePath.join(clone, "README.md"), "utf8")).toBe("second\n");
  });

  it("restores a clone that was edited", () => {
    const { first, clone, sync } = setup(repo);
    sync(first);
    const readme = NodePath.join(clone, "README.md");
    NodeFS.chmodSync(readme, 0o644);
    NodeFS.writeFileSync(readme, "edited\n");
    NodeFS.writeFileSync(NodePath.join(clone, "stray.txt"), "stray\n");
    expect(sync(first)).not.toContain(`${repo.id} is already at`);
    expect(NodeFS.readFileSync(readme, "utf8")).toBe("first\n");
    expect(NodeFS.existsSync(NodePath.join(clone, "stray.txt"))).toBe(false);
  });
});
