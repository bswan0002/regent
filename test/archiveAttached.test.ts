/**
 * `regent archive` of an attached Thread (#513): the user's archive closes its TUI, as
 * `regent detach` does, and archives it once it has detached; a hook's or an agent's is refused
 * unless it passes --force, as its detach is (ADR-0015). The fake layout records each open, and
 * `here` plays the wrapper's close and exit.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The failed workspace's tests make a git repo.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { DaemonClient } from "../src/client/DaemonClient.ts";
import * as Verbs from "../src/client/Verbs.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { Fleet, ThreadArchive } from "../src/threads/operations.ts";
import {
  type AttachSetupOptions,
  awaitingToolBoundary,
  setupAttach,
  setupFamily,
} from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { initRepo, piTurn, single } from "./delegateFixture.ts";
import { rejected, tempStateDir } from "./harness.ts";
import { heldWorkspace } from "./heldWorkspace.ts";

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

      yield* wrapper.closed;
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

      yield* wrapper.closed;
      expect((yield* regent.show(lead.id)).archivedAt).toBeNull();
      yield* wrapper.exited(0);
      const { archived, detached } = yield* Fiber.join(archiving);
      expect(detached).toEqual([{ id: kid.id, thread: "alpha/kid" }]);
      expect(archived.outcome).toBe("archived");
      expect(archived.archived.map((thread) => thread.name)).toEqual(["kid", lead.name]);
    }).pipe(Effect.scoped),
  );

  // #689: the wait reads the fleet, and a settled Thread is live, so it stays in the wait.
  it.effect("waits once for a settled child's TUI, and archives again only after it closes", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { client, verbs, processOf, drain },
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
      yield* piTurn(yield* processOf(fake, kid.id), "Found it.");
      const { wrapper } = yield* attachRunning(kid.id);
      expect((yield* verbs.human.settle({ thread: { ref: kid.id } })).settled.outcome).toBe(
        "settled",
      );
      yield* drain();

      // The user's archive, on a connection that marks its second archive, and the second event
      // its first fleet subscription reads, which it reads only while it still waits.
      let archives = 0;
      const resent = yield* Deferred.make<"archived again">();
      const nextEventRead = yield* Deferred.make<"next event read">();
      const snapshotRead = yield* Deferred.make<void>();
      let subscriptions = 0;
      const counting: DaemonClient = {
        ...client,
        dispatch: (operation, payload, options) => {
          if (operation.name === ThreadArchive.name && ++archives === 2) {
            Deferred.doneUnsafe(resent, Exit.succeed("archived again"));
          }
          return client.dispatch(operation, payload, options);
        },
        subscribe: (operation, input) => {
          const stream = client.subscribe(operation, input);
          if (operation.name !== Fleet.name || ++subscriptions > 1) return stream;
          let read = 0;
          return stream.pipe(
            Stream.tap(() =>
              ++read === 1
                ? Deferred.succeed(snapshotRead, undefined)
                : Deferred.succeed(nextEventRead, "next event read"),
            ),
          );
        },
      };
      const archiving = yield* Verbs.make({ kind: "human" }, () => Effect.succeed(counting))
        .archive({ thread: { ref: lead.id } })
        .pipe(Effect.forkScoped);

      yield* wrapper.closed;
      yield* Deferred.await(snapshotRead);
      // A change to the fleet that leaves the archive's wait as it was.
      yield* verbs.human.rename({ thread: { ref: lead.id }, name: "boss" });
      expect(yield* Effect.raceFirst(Deferred.await(resent), Deferred.await(nextEventRead))).toBe(
        "next event read",
      );
      expect(archives).toBe(1);
      yield* wrapper.exited(0);
      const { archived, detached } = yield* Fiber.join(archiving);
      expect(archives).toBe(2);
      expect(detached).toEqual([{ id: kid.id, thread: "alpha/kid" }]);
      expect(archived.outcome).toBe("archived");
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

      yield* wrapper.closed;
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

  // #738: the example hook archive-when-closed.sh archives a child whose TUI closed, while the
  // archive still waits for its sibling's.
  it.effect(
    "names what a post-detach hook archived meanwhile when another TUI does not close",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          idleThread,
          attachRunning,
          world: { regent, verbs, hooks, processOf, drain },
        } = yield* setupAttach({ config: '[hooks]\npost-detach = ["archive-when-closed"]' });
        const { thread: lead } = yield* idleThread;
        const kids = [];
        for (const name of ["closes", "stays"]) {
          const kid = single(
            (yield* verbs.human.delegate({
              where: { project: "alpha" },
              task: "Investigate.",
              name,
              parent: { ref: lead.id },
            })).delegated,
          ).thread;
          yield* piTurn(yield* processOf(fake, kid.id), "Found it.");
          kids.push({ kid, wrapper: (yield* attachRunning(kid.id)).wrapper });
        }
        const [closes, stays] = kids as [(typeof kids)[0], (typeof kids)[0]];
        const hookArchived = yield* Deferred.make<string>();
        hooks.play((run) =>
          verbs
            .hook(run.credential)
            .archive({ thread: { ref: run.payload.thread!.id }, ifIdle: true })
            .pipe(
              Effect.flatMap(({ archived }) => Deferred.succeed(hookArchived, archived.outcome)),
              Effect.orDie,
              Effect.scoped,
              Effect.as<HookOutcome>({ ok: true }),
            ),
        );
        const archiving = yield* verbs.human
          .archive({ thread: { ref: lead.id } })
          .pipe(Effect.flip, Effect.forkScoped);

        yield* closes.wrapper.closed;
        yield* stays.wrapper.closed;
        yield* closes.wrapper.exited(0);
        expect(yield* Deferred.await(hookArchived)).toBe("archived");
        yield* drain();
        // The other wrapper never reports its TUI's exit.
        yield* TestClock.adjust("30 seconds");
        const error = yield* Fiber.join(archiving);
        expect(error.message).toBe(
          "alpha/stays is still attached: its TUI did not close within 30 seconds, so this archive archived nothing. Close it, then archive again. Meanwhile, another command or a hook archived alpha/closes.",
        );
        expect((yield* regent.show(closes.kid.id)).archivedAt).not.toBeNull();
        expect((yield* regent.show(lead.id)).archivedAt).toBeNull();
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
        yield* wrapper.closed;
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
      yield* wrapper.closed;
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
      yield* wrapper.closed;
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
      yield* wrapper.closed;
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
      yield* wrapper.closed;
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

/** The attach's open timeout (`OPEN_TIMEOUT` in `src/attach/AttachModule.ts`). */
const OPEN_TIMEOUT = "60 seconds";

/**
 * A Thread whose restore after `regent unarchive` is held, then fails (#620), with a child, idle
 * headless, that it took while the restore was held. `fail` lets the restore fail.
 */
const failingRestoreWithChild = (options: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const root = yield* tempStateDir;
    initRepo(NodePath.join(root, "alpha"));
    const held = yield* heldWorkspace;
    const fixture = yield* setupAttach({ ...options, root, projectKeys: held.projectToml });
    const { fake } = fixture;
    const { regent, verbs, subscribe } = fixture.world;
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
    const settled = yield* subscribe("workspace.settled", { threadId: lead.id }).pipe(
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    expect(settled.state).toBe("removed");

    held.holdAndFail();
    const unarchiving = yield* verbs.human
      .unarchive({ thread: { ref: lead.id } })
      .pipe(Effect.flip, Effect.forkScoped);
    yield* held.started;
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
    return {
      ...fixture,
      kid,
      fail: Effect.gen(function* () {
        held.release();
        expect((yield* Fiber.join(unarchiving))._tag).toBe("WorkspaceFailed");
      }),
      /** The child's attach ended, and nothing ran it headless again. */
      endedArchived: Effect.gen(function* () {
        const after = yield* regent.show(kid.id);
        expect(after.archivedAt).not.toBeNull();
        expect(after.attach).toBeNull();
        expect(
          after.recentMessages.filter((m) => m.sender === "regent" || m.status !== "delivered"),
        ).toEqual([]);
        expect(fake.processes.filter((p) => p.spec.threadId === kid.id)).toHaveLength(processes);
      }),
    };
  });

// #651: the archive cannot wait for a TUI, so it closes each attached descendant's as the Daemon.
describe("an attached descendant under a failed workspace", () => {
  it.effect("has its TUI closed, and nothing restarts it headless", () =>
    Effect.gen(function* () {
      const {
        kid,
        fail,
        endedArchived,
        attachRunning,
        world: { regent, drain },
      } = yield* failingRestoreWithChild();
      const { wrapper, pi } = yield* attachRunning(kid.id);
      yield* pi.humanTypes;

      yield* fail;
      yield* wrapper.closed;
      expect((yield* regent.show(kid.id)).attach?.closingBy).toBe("daemon");
      // The TUI closes mid-turn: an archived Thread gets no continuation.
      yield* wrapper.exited(0);
      yield* drain();
      yield* endedArchived;
    }).pipe(Effect.scoped),
  );

  it.effect("ends at its open timeout when its pane opened and no wrapper claimed it", () =>
    Effect.gen(function* () {
      const {
        kid,
        fail,
        endedArchived,
        world: { regent, verbs, layout, drain },
      } = yield* failingRestoreWithChild();
      yield* verbs.human.attach({ thread: { ref: kid.id } });
      yield* layout.opened(1);
      // The restore holds its effect.
      yield* drain({ held: 1 });
      expect((yield* regent.show(kid.id)).attach?.status).toBe("opening");

      yield* fail;
      expect((yield* regent.show(kid.id)).attach?.closingBy).toBe("daemon");
      yield* TestClock.adjust(OPEN_TIMEOUT);
      yield* drain({ advance: true });
      yield* endedArchived;
    }).pipe(Effect.scoped),
  );

  it.effect("ends at its handoff when its yield waited for the turn's tool boundary", () =>
    Effect.gen(function* () {
      const {
        fake,
        kid,
        fail,
        endedArchived,
        world: { regent, verbs, layout, drain },
      } = yield* failingRestoreWithChild({ driver: { holdInterrupts: true } });
      yield* verbs.human.send({ to: { ref: kid.id }, body: "Keep going." });
      // The restore holds its effect.
      yield* drain({ held: 1 });
      const process = fake.processes.findLast((p) => p.spec.threadId === kid.id)!;
      yield* process.startTurn;
      yield* process.handled;
      const boundary = yield* awaitingToolBoundary(regent.peek(kid.id));
      yield* verbs.human.attach({ thread: { ref: kid.id } });
      yield* boundary;
      yield* layout.opened(1);
      expect((yield* regent.show(kid.id)).attach?.status).toBe("handoff");

      yield* fail;
      expect((yield* regent.show(kid.id)).attach?.closingBy).toBe("daemon");
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.interrupted(1);
      yield* process.endTurn("interrupted", "Halfway through.");
      yield* process.ackInterrupt;
      yield* drain({ advance: true });
      yield* endedArchived;
    }).pipe(Effect.scoped),
  );
});
