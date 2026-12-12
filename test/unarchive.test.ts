/**
 * `regent unarchive` (#566): an archived Thread comes back under its name and parent, its next
 * Message resumes its harness session, and an isolated workspace its archive removed is made again
 * on its branch at its old path first. Real git in temp repos, a fake Claude process.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Tests remove and inspect real git checkouts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeCli } from "./cliInProcess.ts";
import { type CreateFixture, gitIn, hooksOf, setupCreate, single } from "./createFixture.ts";
import { rejected } from "./harness.ts";

const CLAUDE_MODEL = "claude-haiku-5-5";

/** An isolated Claude worker that ran one turn, so its session must be resumed. */
const claudeWorker = (fixture: CreateFixture) =>
  Effect.gen(function* () {
    const { thread, workspace } = single(
      yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        task: "Fix the parser.",
        name: "impl",
        isolation: "isolated",
        overrides: { harness: "claude", model: CLAUDE_MODEL },
      }),
    );
    const process = yield* fixture.world.processOf(fixture.world.claude, thread.id);
    yield* fixture.world.drain();
    const hooks = hooksOf(process);
    yield* hooks.prompt("p1", process.prompts[0]!);
    yield* hooks.stop("p1", "Fixed.");
    yield* process.result({
      outcome: "completed",
      finalText: "Fixed.",
      promptRefs: [process.promptRefs[0]!],
    });
    yield* process.handled;
    yield* fixture.world.drain();
    return { thread, process, path: workspace.path };
  });

const commitIn = (dir: string, name: string) => {
  NodeFS.writeFileSync(NodePath.join(dir, name), `${name}\n`);
  gitIn(dir, "add", name);
  gitIn(dir, "commit", "-q", "-m", `add ${name}`);
};

/** Sends the Thread a Message and returns the Claude process that took it. */
const messaged = (fixture: CreateFixture, threadId: string, body: string) =>
  Effect.gen(function* () {
    yield* fixture.world.verbs.human.send({ to: { ref: threadId }, body });
    yield* fixture.world.drain();
    return fixture.world.claude.latest;
  });

describe("regent unarchive", () => {
  it.effect(
    "makes again the worktree an archive hook removed, and resumes the Claude session there",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate({ git: true });
        const { thread, process, path } = yield* claudeWorker(fixture);
        // Unmerged work keeps the workspace on archive; then a hook deletes it outside git.
        commitIn(path, "parser.txt");
        yield* fixture.world.regent.archive(thread.id);
        expect(yield* fixture.regent.settled(thread.id)).toMatchObject({ state: "kept" });
        NodeFS.rmSync(path, { recursive: true, force: true });

        const cli = yield* makeCli(fixture.world).run(["unarchive", thread.id], {
          cwd: fixture.alpha,
        });
        expect(cli.stderr).toBe("");
        expect(cli.stdout).toBe(
          `Unarchived alpha:impl (${thread.id}). Made its workspace again at ${path}.\n`,
        );
        expect(gitIn(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("impl");
        expect(NodeFS.existsSync(NodePath.join(path, "parser.txt"))).toBe(true);
        const back = yield* fixture.regent.show("impl");
        expect(back).toMatchObject({
          id: thread.id,
          archivedAt: null,
          workspace: { path, state: "ready", reason: null },
          session: { current: process.sessionRef },
        });
        const kept = (yield* fixture.world.regent.attention(true)).filter(
          (item) => item.kind === "workspace-kept" && item.resolvedAt === null,
        );
        expect(kept).toEqual([]);

        const resumed = yield* messaged(fixture, thread.id, "Now add tests.");
        expect(resumed).not.toBe(process);
        expect(resumed.spec).toMatchObject({
          threadId: thread.id,
          cwd: path,
          sessionRef: process.sessionRef,
          mustResume: true,
        });
        expect(resumed.prompts.at(-1)).toContain("Now add tests.");
      }).pipe(Effect.scoped),
  );

  it.effect("makes the branch again from HEAD when the archive deleted it as merged", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const { thread, process, path } = yield* claudeWorker(fixture);
      yield* fixture.world.regent.archive(thread.id);
      expect(yield* fixture.regent.settled(thread.id)).toMatchObject({ state: "removed" });
      expect(NodeFS.existsSync(path)).toBe(false);

      const { unarchived, workspaceRestored } = yield* fixture.world.verbs.human.unarchive({
        thread: { ref: thread.id },
      });
      expect(workspaceRestored).toBe(true);
      expect(unarchived.thread.workspace).toMatchObject({ path, state: "ready" });
      expect(gitIn(path, "rev-parse", "HEAD")).toBe(gitIn(fixture.alpha, "rev-parse", "HEAD"));
      const resumed = yield* messaged(fixture, thread.id, "Again.");
      expect(resumed.spec).toMatchObject({ cwd: path, sessionRef: process.sessionRef });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a workspace still on disk, and changes nothing for a live Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const { thread, path } = yield* claudeWorker(fixture);
      commitIn(path, "parser.txt");
      yield* fixture.world.regent.archive(thread.id);
      expect(yield* fixture.regent.settled(thread.id)).toMatchObject({ state: "kept" });

      const first = yield* fixture.world.verbs.human.unarchive({ thread: { ref: thread.id } });
      expect(first.workspaceRestored).toBe(false);
      expect(first.unarchived).toMatchObject({
        outcome: "unarchived",
        thread: { archivedAt: null, workspace: { path, state: "ready" } },
      });
      const again = yield* fixture.world.verbs.human.unarchive({ thread: { ref: thread.id } });
      expect(again.unarchived.outcome).toBe("not-archived");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves it archived when the workspace cannot be made, and a retry can", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const { thread, path } = yield* claudeWorker(fixture);
      yield* fixture.world.regent.archive(thread.id);
      expect(yield* fixture.regent.settled(thread.id)).toMatchObject({ state: "removed" });
      // Something else took the path.
      NodeFS.writeFileSync(path, "in the way\n");

      const failed = yield* Effect.flip(
        fixture.world.verbs.human.unarchive({ thread: { ref: thread.id } }),
      );
      expect(failed._tag).toBe("WorkspaceFailed");
      expect(failed.message).toMatch(/^Could not create the workspace for alpha:impl: /);
      expect((yield* fixture.regent.show(thread.id)).archivedAt).not.toBeNull();

      NodeFS.rmSync(path);
      const { workspaceRestored } = yield* fixture.world.verbs.human.unarchive({
        thread: { ref: thread.id },
      });
      expect(workspaceRestored).toBe(true);
      expect(gitIn(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("impl");
    }).pipe(Effect.scoped),
  );

  it.effect("is refused when another directory took the workspace's path", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const { thread, path } = yield* claudeWorker(fixture);
      yield* fixture.world.regent.archive(thread.id);
      expect(yield* fixture.regent.settled(thread.id)).toMatchObject({ state: "removed" });
      NodeFS.mkdirSync(path);
      NodeFS.writeFileSync(NodePath.join(path, "notes.txt"), "someone else's\n");

      const refused = yield* rejected(
        fixture.world.verbs.human.unarchive({ thread: { ref: thread.id } }),
      );
      expect(refused.error.message).toBe(
        `${path} is no longer a checkout of ${NodeFS.realpathSync(fixture.alpha)}, so alpha:impl's workspace cannot come back there. Move it away, then unarchive it.`,
      );
      expect((yield* fixture.regent.show(thread.id)).archivedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("is refused while its name is taken or its parent is archived", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        world: { verbs },
      } = fixture;
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const kid = single(
        yield* verbs.human.create({
          where: { project: "alpha" },
          task: "Look.",
          name: "kid",
          parent: { ref: lead.id },
        }),
      ).thread;
      yield* fixture.world.regent.archive(lead.id);

      const orphan = yield* rejected(verbs.human.unarchive({ thread: { ref: kid.id } }));
      expect(orphan.error.message).toBe(
        `alpha:kid's parent alpha:lead is archived. Unarchive it first (\`regent unarchive ${lead.id}\`), or bring alpha:kid back without it (\`regent unarchive ${kid.id} --no-parent\`).`,
      );
      const other = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const taken = yield* rejected(verbs.human.unarchive({ thread: { ref: lead.id } }));
      expect(taken.error.message).toBe(
        `A live Thread already has the name alpha:lead (${other.id}). Rename or archive it, then unarchive ${lead.id}.`,
      );
    }).pipe(Effect.scoped),
  );
});
