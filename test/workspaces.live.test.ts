/**
 * The Real-Harness contract suite for isolated Workspaces (#16, #53): the real CLI, Daemon, git,
 * wt, Rex, and Claude Code on Haiku, in temp git repos under `~/Dev`. Opt-in: `pnpm test:live`
 * (see `liveFixture.ts`). wt needs git 2.43 or newer first on PATH; with an older one the wt
 * preset case skips and says why.
 *
 * - The `wt` preset round trip: an isolated Delegate makes its Workspace with `wt switch`, the
 *   Child replies from it, and archiving the clean, merged Workspace removes it with `wt remove`.
 * - A Claude Child born in a hidden TUI in a `git-worktree` Workspace (a sibling of the repo, so
 *   inside the trusted `~/Dev`) replies to a real Claude Parent, whose next turn reads the Reply.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Live tests make real git repos and read wt's paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { parseVersion } from "../src/version.ts";
import { describeWtGitProblem, WT_GIT_FIX } from "../src/workspaces/wtGit.ts";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/**
 * Why the git first on PATH cannot run wt, or undefined when it can or cannot be read (#82). The
 * Daemon the fixture starts inherits this PATH, so its wt preset runs the same git.
 */
const wtGitProblem = (): string | undefined => {
  let output: string;
  try {
    output = NodeChildProcess.execFileSync("sh", ["-c", "command -v git && git --version"], {
      encoding: "utf8",
    });
  } catch {
    return undefined;
  }
  const [path = "git", ...rest] = output.trim().split("\n");
  const version = parseVersion(rest.join("\n"));
  return version === undefined ? undefined : describeWtGitProblem({ version, path });
};

/** A Claude Project whose root is a git repo with one commit. */
const gitProject = (live: LiveFixture, name: string) => {
  const root = live.project(name, { harness: "claude", model: CLAUDE_MODEL });
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  return root;
};

describe.skipIf(!LIVE)("isolated Workspaces, live", () => {
  let live: LiveFixture;
  const roots: Array<string> = [];
  beforeAll(() => {
    live = makeLiveFixture("ws");
  });
  afterAll(async () => {
    // A failed run may leave worktrees beside the repos or under wt's ~/wt.
    for (const root of roots) {
      for (const parent of [NodePath.dirname(root), NodePath.join(NodeOS.homedir(), "wt")]) {
        for (const entry of NodeFS.existsSync(parent) ? NodeFS.readdirSync(parent) : []) {
          if (entry.startsWith(`${NodePath.basename(root)}.`)) {
            NodeFS.rmSync(NodePath.join(parent, entry), { recursive: true, force: true });
          }
        }
      }
    }
    await live?.cleanup();
  }, CLEANUP_TIMEOUT);

  const replied = async (requestId: string) => {
    const request = async () =>
      (await live.regent("requests", "--all")).requests.find(
        (candidate: { id: string }) => candidate.id === requestId,
      );
    await expect.poll(async () => (await request())?.state, POLL).toBe("replied");
    return request();
  };

  const removedAfterArchive = async (threadId: string) => {
    await live.regent("archive", threadId);
    await expect
      .poll(async () => (await live.show(threadId)).workspace.state, POLL)
      .toBe("removed");
  };

  it(
    "the wt preset makes the Workspace with wt switch and removes it with wt remove",
    async ({ skip }) => {
      const problem = wtGitProblem();
      if (problem !== undefined) skip(`${problem} ${WT_GIT_FIX}`);
      const root = gitProject(live, "wtpreset");
      roots.push(root);
      live.appendProject("wtpreset", '[workspace]\npreset = "wt"\n');
      const result = await live.regent(
        "delegate",
        "--project",
        "wtpreset",
        "--isolation",
        "isolated",
        "--born",
        "headless",
        "--name",
        "impl",
        "Run `git branch --show-current` and reply with just its output.",
      );
      const path: string = result.workspace.path;
      expect(result.workspace).toMatchObject({
        isolation: "isolated",
        provider: "command",
        branch: "regent/impl",
        state: "ready",
      });
      expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("regent/impl");
      expect((await replied(result.requestId)).outcome).toContain("regent/impl");
      await removedAfterArchive(result.thread.id);
      expect(NodeFS.existsSync(path)).toBe(false);
      expect(git(root, "branch", "--format=%(refname:short)")).toBe("main");
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "a Claude Child born in a hidden TUI in a git-worktree Workspace replies to its Claude Parent",
    async () => {
      const root = gitProject(live, "worktree");
      roots.push(root);
      const lead = await live.regent(
        "new",
        "--project",
        "worktree",
        "--name",
        "lead",
        "--born",
        "headless",
        "Reply with just: ready",
      );
      await live.turnEnded("worktree/lead", undefined);
      const before = await live.mark("worktree/lead");
      const result = await live.regent(
        "delegate",
        "--project",
        "worktree",
        "--parent",
        "lead",
        "--isolation",
        "isolated",
        "--born",
        "tui",
        "--name",
        "kid",
        "Run `pwd` with your Bash tool and reply with just its output.",
      );
      const path = NodePath.join(NodePath.dirname(root), `${NodePath.basename(root)}.regent-kid`);
      expect(result.workspace).toMatchObject({ provider: "git-worktree", path, state: "ready" });
      expect((await replied(result.requestId)).outcome).toContain(path);
      // The Reply Woke the Parent: a turn regent started, reading it.
      const woke = await live.turnEnded("worktree/lead", before);
      expect(woke).toMatchObject({ status: "completed", origin: "regent" });
      const parent = await live.show(lead.id);
      expect(
        parent.recentMessages.some((message: { body: string }) => message.body.includes(path)),
      ).toBe(true);
      await removedAfterArchive(result.thread.id);
      expect(NodeFS.existsSync(path)).toBe(false);
    },
    SCENARIO_TIMEOUT,
  );
});
