/**
 * `regent archive` of an attached Thread (#513): the user's archive closes its TUI, as
 * `regent detach` does, and archives it once it has detached; a hook's or an agent's is refused
 * unless it passes --force, as its detach is (ADR-0015). The fake layout records each open, and
 * `here` plays the wrapper's close and exit.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The failed workspace's test writes its scripts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { setupAttach, setupFamily } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { initRepo, piTurn, single } from "./delegateFixture.ts";
import { rejected, tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";

/** An attached Thread whose `post-create` hook stays running, so the test can act as that hook. */
const attachedWithHook = Effect.gen(function* () {
  const fixture = yield* setupAttach({ config: '[hooks.post-create]\nhand = ["hand"]' });
  const done = yield* Deferred.make<HookOutcome>();
  fixture.world.hooks.play(() => Deferred.await(done));
  const run = yield* fixture.world.hooks.next.pipe(Effect.forkScoped);
  const { thread } = yield* fixture.idleThread;
  const hookRun = yield* Fiber.join(run);
  const { wrapper } = yield* fixture.attachRunning(thread.id);
  return { ...fixture, thread, wrapper, asHook: fixture.world.verbs.hook(hookRun.credential) };
});

describe("the user's regent archive of an attached Thread", () => {
  it.effect("closes its TUI, then archives it once it has detached", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        alpha,
        world: { regent, drain, root, stateDir },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      const archiving = yield* makeCli({ root, stateDir })
        .run(["archive", thread.id], { cwd: alpha })
        .pipe(Effect.forkScoped);

      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      const closing = yield* regent.show(thread.id);
      expect(closing.attach?.closingBy).toBe("human");
      expect(closing.archivedAt).toBeNull();

      yield* wrapper.exited(0);
      const cli = yield* Fiber.join(archiving);
      expect(cli.code).toBe(0);
      expect(cli.stdout).toBe(
        `Closed alpha/${thread.name}'s TUI, which detached it.\nArchived alpha/${thread.name} (${thread.id}). Read it with \`regent show ${thread.id}\`.\n`,
      );
      yield* drain();
      const archived = yield* regent.show(thread.id);
      expect(archived).toMatchObject({ mode: "headless", attach: null });
      expect(archived.archivedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("closes a child's TUI, then archives the subtree in one command", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, processOf },
      } = yield* setupAttach();
      const { thread: lead } = yield* idleThread;
      const kid = single(
        (yield* verbs.human.delegate({
          where: { project: "alpha" },
          task: "Investigate.",
          name: "kid",
          parent: { ref: lead.id },
        })).delegated,
      ).thread;
      yield* piTurn(yield* processOf(fake, kid.id), "Halfway.", "interrupted");
      const { wrapper } = yield* attachRunning(kid.id);
      const archiving = yield* verbs.human
        .archive({ thread: { ref: lead.id } })
        .pipe(Effect.forkScoped);

      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      expect((yield* regent.show(lead.id)).archivedAt).toBeNull();
      yield* wrapper.exited(0);
      const { archived, detached } = yield* Fiber.join(archiving);
      expect(detached).toEqual([{ id: kid.id, thread: "alpha/kid" }]);
      expect(archived.outcome).toBe("archived");
      expect(archived.archived.map((thread) => thread.name)).toEqual(["kid", lead.name]);
    }).pipe(Effect.scoped),
  );

  it.effect("archives nothing when a TUI does not close in time, and names the Thread", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      const archiving = yield* verbs.human
        .archive({ thread: { ref: thread.id } })
        .pipe(Effect.flip, Effect.forkScoped);

      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      // The wrapper never reports its TUI's exit.
      yield* TestClock.adjust("30 seconds");
      const error = yield* Fiber.join(archiving);
      expect(error.message).toBe(
        `alpha/${thread.name} is still attached: its TUI did not close within 30 seconds, so nothing was archived. Close it, then archive again.`,
      );
      const after = yield* regent.show(thread.id);
      expect(after.archivedAt).toBeNull();
      expect(after.attach?.status).toBe("running");
    }).pipe(Effect.scoped),
  );

  // #566: an agent run with the human's environment archives as the human, so the guard is
  // whether the human typed in the TUI lately, not who asks.
  it.effect(
    "--if-idle leaves live a Thread the human typed in lately, until --force or 30 quiet minutes",
    () =>
      Effect.gen(function* () {
        const {
          idleThread,
          attachRunning,
          alpha,
          world: { regent, verbs, drain, root, stateDir },
        } = yield* setupAttach();
        const { thread } = yield* idleThread;
        const { pi, wrapper } = yield* attachRunning(thread.id);
        yield* pi.humanTypes;
        yield* pi.settles();
        yield* drain();
        expect((yield* regent.show(thread.id)).turnState).toBe("idle");

        const cli = yield* makeCli({ root, stateDir }).run(["archive", "--if-idle", thread.id], {
          cwd: alpha,
        });
        expect(cli.code).toBe(2);
        expect(cli.stdout).toBe(
          [
            `Left alpha/${thread.name} (${thread.id}) live: it has work outstanding.`,
            `  alpha/${thread.name} is attached, and a turn the human typed in its TUI ran in the last 30 minutes.`,
            "Archive it with --force to close that TUI anyway.",
            "",
          ].join("\n"),
        );
        yield* drain();
        const kept = yield* regent.show(thread.id);
        expect(kept.archivedAt).toBeNull();
        expect(kept.attach?.status).toBe("running");
        expect(kept.attach?.closingBy).toBeUndefined();

        // Half an hour on, the human has stopped talking to it.
        yield* TestClock.adjust("31 minutes");
        const archiving = yield* verbs.human
          .archive({ thread: { ref: thread.id }, ifIdle: true })
          .pipe(Effect.forkScoped);
        expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
        yield* wrapper.exited(0);
        expect((yield* Fiber.join(archiving)).archived.outcome).toBe("archived");
      }).pipe(Effect.scoped),
  );

  it.effect("--if-idle --force closes a TUI the human just typed in", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* pi.settles();
      yield* drain();
      const archiving = yield* verbs.human
        .archive({ thread: { ref: thread.id }, ifIdle: true, force: true })
        .pipe(Effect.forkScoped);
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      yield* wrapper.exited(0);
      expect((yield* Fiber.join(archiving)).archived.outcome).toBe("archived");
      expect((yield* regent.show(thread.id)).archivedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("--if-idle does not count the attach as work", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      const archiving = yield* verbs.human
        .archive({ thread: { ref: thread.id }, ifIdle: true })
        .pipe(Effect.forkScoped);
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      yield* wrapper.exited(0);
      expect((yield* Fiber.join(archiving)).archived.outcome).toBe("archived");
      expect((yield* regent.show(thread.id)).archivedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );
});

describe("an agent's regent archive of an attached descendant", () => {
  it.effect("is refused with the --force hint, and --force closes its TUI and archives it", () =>
    Effect.gen(function* () {
      const {
        fake,
        attachRunning,
        parent,
        child,
        world: { regent, verbs, processOf },
      } = yield* setupFamily();
      const asParent = verbs.of(yield* processOf(fake, parent.id));
      const { wrapper } = yield* attachRunning(child.id);

      const refused = yield* rejected(asParent.archive({ thread: { ref: child.id } }));
      expect(refused.error.message).toBe(
        `Thread alpha/${child.name} is attached. Close its TUI, then archive it. Or archive it with --force, which closes that TUI first.`,
      );
      const kept = yield* regent.show(child.id);
      expect(kept.attach?.status).toBe("running");
      expect(kept.attach?.closingBy).toBeUndefined();

      const archiving = yield* asParent
        .archive({ thread: { ref: child.id }, force: true })
        .pipe(Effect.forkScoped);
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      expect((yield* regent.show(child.id)).attach?.closingBy).toBe("agent");
      yield* wrapper.exited(0);
      expect((yield* Fiber.join(archiving)).archived.outcome).toBe("archived");
      expect((yield* regent.show(child.id)).archivedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );
});

describe("a hook's regent archive of an attached Thread", () => {
  it.effect("with --if-idle and no --force leaves it live and exits busy, every time", () =>
    Effect.gen(function* () {
      const {
        thread,
        asHook,
        world: { regent },
      } = yield* attachedWithHook;
      for (const _replay of [1, 2]) {
        const { archived } = yield* asHook.archive({ thread: { ref: thread.id }, ifIdle: true });
        expect(archived.outcome).toBe("busy");
        expect(archived.busy.map((item) => item.kind)).toEqual(["attached"]);
      }
      const refused = yield* rejected(
        Effect.scoped(asHook.archive({ thread: { ref: thread.id } })),
      );
      expect(refused.error.message).toMatch(/Or archive it with --force/);
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("with --force closes the TUI the user opened, archives, and replays harmlessly", () =>
    Effect.gen(function* () {
      const {
        thread,
        wrapper,
        asHook,
        world: { regent },
      } = yield* attachedWithHook;
      const archiving = yield* asHook
        .archive({ thread: { ref: thread.id }, ifIdle: true, force: true })
        .pipe(Effect.forkScoped);
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("hook:hand");
      yield* wrapper.exited(0);
      expect((yield* Fiber.join(archiving)).archived.outcome).toBe("archived");
      const replay = yield* asHook.archive({
        thread: { ref: thread.id },
        ifIdle: true,
        force: true,
      });
      expect(replay.archived.outcome).toBe("already-archived");
      expect(replay.detached).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

// #651: a workspace that cannot be made archives its Thread's subtree (#620), which cannot be
// refused or wait, so it closes each attached descendant's TUI as the Daemon, and the detach that
// follows hands nothing back to headless.
describe("a failed workspace under an attached descendant", () => {
  it.effect("closes the child's TUI, and nothing restarts it headless", () =>
    Effect.gen(function* () {
      const root = yield* tempStateDir;
      initRepo(NodePath.join(root, "alpha"));
      const bin = yield* tempStateDir;
      const made = NodePath.join(bin, "made");
      const release = NodePath.join(bin, "release");
      const fail = NodePath.join(bin, "fail");
      NodeFS.writeFileSync(release, "");
      const hold = [
        `touch ${made}`,
        `while [ ! -e ${release} ]; do sleep 0.05; done`,
        `if [ -e ${fail} ]; then echo 'disk quota exceeded' >&2; exit 3; fi`,
      ];
      const script = (name: string, body: ReadonlyArray<string>) => {
        const path = NodePath.join(bin, name);
        NodeFS.writeFileSync(path, `#!/bin/sh\n${body.join("\n")}\n`, { mode: 0o755 });
        return path;
      };
      const create = script("create.sh", [
        ...hold,
        'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
        'echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
      ]);
      const restore = script("restore.sh", hold);
      const remove = script("remove.sh", ['git worktree remove "$REGENT_WORKSPACE_PATH"']);
      const {
        fake,
        attachRunning,
        world: { regent, verbs, drain, subscribe },
      } = yield* setupAttach({
        root,
        projectKeys: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "sh ${remove}"\nrestore = "sh ${restore}"\n`,
      });
      const settled = (threadId: string) =>
        subscribe("workspace.settled", { threadId }).pipe(
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      // A Thread in its own workspace, archived, which removes the workspace.
      const lead = single(
        (yield* verbs.human.delegate({
          where: { project: "alpha" },
          task: "Fix the parser.",
          name: "lead",
          isolation: "isolated",
        })).delegated,
      ).thread;
      yield* piTurn(yield* fake.started(lead.id), "Fixed.");
      yield* regent.archive(lead.id);
      expect((yield* settled(lead.id)).state).toBe("removed");

      // Its restore holds, then fails. Meanwhile it takes a child, whose TUI the user opens and
      // types in.
      NodeFS.rmSync(made);
      NodeFS.rmSync(release);
      NodeFS.writeFileSync(fail, "");
      const unarchiving = yield* verbs.human
        .unarchive({ thread: { ref: lead.id } })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* waitOutsideDaemon("the restore script has started", () => NodeFS.existsSync(made));
      const kid = single(
        (yield* verbs.human.delegate({
          where: { project: "alpha" },
          task: "Look around.",
          name: "kid",
          parent: { ref: lead.id },
        })).delegated,
      ).thread;
      // Its Request's send waits behind the restore, on the parent's queue; a Message wakes it.
      yield* verbs.human.send({ to: { ref: kid.id }, body: "Start." });
      yield* piTurn(yield* fake.started(kid.id), "Looked.");
      const processes = fake.processes.filter((p) => p.spec.threadId === kid.id).length;
      const { wrapper, pi } = yield* attachRunning(kid.id);
      yield* pi.humanTypes;

      NodeFS.writeFileSync(release, "");
      expect((yield* Fiber.join(unarchiving))._tag).toBe("WorkspaceFailed");
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      const closing = yield* regent.show(kid.id);
      expect(closing.archivedAt).not.toBeNull();
      expect(closing.attach?.closingBy).toBe("daemon");

      // The TUI closes mid-turn: an archived Thread gets no continuation, and no process.
      yield* wrapper.exited(0);
      yield* drain();
      const after = yield* regent.show(kid.id);
      expect(after.attach).toBeNull();
      expect(after.recentMessages.map((m) => [m.body, m.status])).toEqual([
        ["Start.", "delivered"],
      ]);
      expect(fake.processes.filter((p) => p.spec.threadId === kid.id)).toHaveLength(processes);
    }).pipe(Effect.scoped),
  );
});
