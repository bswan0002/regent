/**
 * The mode hooks (#177, ADR-0015) at the daemon socket: `post-attach` and `post-detach` for the
 * Thread whose TUI opened or closed, `post-parent-attach` and `post-parent-detach` for each of its
 * children, and the follow-the-parent recipe built from them. The fake hook runner records each
 * payload and plays a hook's `regent` calls with its credential; `here` plays the wrapper.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ThreadAttach, ThreadDetach } from "../src/attach/operations.ts";
import type * as Config from "../src/config/Config.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { ThreadCreate } from "../src/threads/operations.ts";
import { setupAttach } from "./attachFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { connect, isRejection, rejected } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { single } from "./delegateFixture.ts";

const OK: HookOutcome = { ok: true };

const MODE_HOOKS = [
  "[hooks]",
  'post-attach = ["attached"]',
  'post-detach = ["detached"]',
  'post-parent-attach = ["parent-attached"]',
  'post-parent-detach = ["parent-detached"]',
].join("\n");

describe("the mode hooks", () => {
  it.effect("post-attach and post-detach run with the attach's requestedBy and origin", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        here,
        world: { verbs, hooks, drain },
      } = yield* setupAttach({ config: MODE_HOOKS });
      const { thread } = yield* idleThread;
      const terminal = here(thread.id, { origin: "block:origin" });
      yield* terminal.ready("block:tui");
      yield* terminal.started;
      const attached = yield* hooks.next;
      expect(attached.argv).toEqual(["attached"]);
      expect(attached.payload).toMatchObject({
        event: "post-attach",
        thread: { id: thread.id, mode: "attached", attach: { status: "running" } },
        parent: null,
        attach: {
          id: terminal.attachId,
          requestedBy: "human",
          origin: "block:origin",
          block: "block:tui",
        },
        depth: 0,
      });

      yield* verbs.human.detach({ thread: { ref: thread.id } });
      yield* terminal.instruction;
      yield* terminal.exited(129);
      const detached = yield* hooks.next;
      expect(detached.payload).toMatchObject({
        event: "post-detach",
        thread: { id: thread.id, mode: "headless", attach: null },
        attach: {
          id: terminal.attachId,
          requestedBy: "human",
          origin: "block:origin",
          block: "block:tui",
          detachedBy: "human",
        },
        depth: 0,
      });
      // A Thread with no children runs no parent hooks.
      yield* drain();
      expect(hooks.runs.map((run) => run.payload.event)).toEqual(["post-attach", "post-detach"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a parent's attach and detach run the parent hooks for each child", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { verbs, hooks, drain },
      } = yield* setupAttach({
        config: MODE_HOOKS,
      });
      const { thread: parent } = yield* idleThread;
      const children = [];
      for (const task of ["Review it.", "Test it."]) {
        const child = single(
          (yield* verbs.human.delegate({
            where: { project: "alpha" },
            task,
            role: "general",
            parent: { ref: parent.id },
          })).delegated,
        );
        yield* drain();
        expect(fake.processes.some((p) => p.spec.threadId === child.thread.id)).toBe(true);
        children.push(child.thread.id);
      }
      const { wrapper } = yield* attachRunning(parent.id);
      yield* drain();
      expect(hooks.runs).toHaveLength(3);
      const attachRuns = hooks.runs.filter((run) => run.payload.event === "post-parent-attach");
      expect(attachRuns.map((run) => run.payload.thread?.id).toSorted()).toEqual(
        children.toSorted(),
      );
      for (const run of attachRuns) {
        expect(run.argv).toEqual(["parent-attached"]);
        expect(run.payload).toMatchObject({
          parent: { id: parent.id, mode: "attached" },
          attach: { requestedBy: "human", block: "block:test" },
        });
      }

      yield* wrapper.exited(0);
      yield* drain();
      expect(hooks.runs).toHaveLength(6);
      const detachRuns = hooks.runs.filter((run) => run.payload.event === "post-parent-detach");
      expect(detachRuns.map((run) => run.payload.thread?.id).toSorted()).toEqual(
        children.toSorted(),
      );
      expect(detachRuns[0]!.payload).toMatchObject({
        parent: { id: parent.id },
        attach: { requestedBy: "human", detachedBy: null },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a hook's attach and detach run their hooks one causation step deeper", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({
        config: [
          '[hooks.post-create]\nopen = ["open"]',
          '[hooks.post-attach]\nclose = ["close"]',
          '[hooks]\npost-detach = ["detached"]',
        ].join("\n"),
      });
      // The Thread has a session to attach only after its first turn.
      const gate = yield* Deferred.make<void>();
      fixture.world.hooks.play((run) =>
        run.payload.event === "post-detach"
          ? Effect.succeed(OK)
          : Effect.scoped(
              Effect.gen(function* () {
                yield* Deferred.await(gate);
                const hook = yield* connect(fixture.world.socketPath, {
                  hook: { credential: run.credential },
                });
                const threadId = run.payload.thread!.id;
                if (run.payload.event === "post-create") {
                  yield* hook.dispatch(ThreadAttach, {}, { threadId });
                } else {
                  yield* hook.dispatch(ThreadDetach, {}, { threadId });
                }
                return OK;
              }),
            ).pipe(Effect.orDie),
      );
      const { thread } = yield* fixture.idleThread;
      yield* Deferred.succeed(gate, undefined);
      yield* fixture.world.layout.opened(1);
      const wrapper = fixture.wrapperFor(fixture.world.layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      // post-create's hook attached it (depth 1); post-attach's hook closes it (depth 2).
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      yield* wrapper.exited(129);
      yield* fixture.world.drain();
      const runs = fixture.world.hooks.runs;
      const of = (event: string) => runs.find((run) => run.payload.event === event)!.payload;
      expect(of("post-attach")).toMatchObject({
        thread: { id: thread.id },
        attach: { requestedBy: "hook:open" },
        depth: 1,
      });
      expect(of("post-detach")).toMatchObject({
        thread: { id: thread.id },
        attach: { requestedBy: "hook:open", detachedBy: "hook:close" },
        depth: 2,
      });
    }).pipe(Effect.scoped),
  );
});

describe("the mode hooks' permission cap (#187)", () => {
  it.effect("a parent hook is capped at the parent's mode, whose TUI closed, not the child's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({
        config: '[hooks]\npost-parent-detach = ["parent-detached"]',
      });
      const replies: Array<unknown> = [];
      fixture.world.hooks.play((run) =>
        Effect.scoped(
          Effect.gen(function* () {
            const hook = yield* connect(fixture.world.socketPath, {
              hook: { credential: run.credential },
            });
            replies.push(
              yield* hook.tryDispatch(ThreadCreate, {
                cwd: fixture.alpha,
                name: "made",
                permissionMode: "bypassPermissions",
              }),
            );
            return OK;
          }),
        ).pipe(Effect.orDie),
      );
      const { thread: parent } = yield* fixture.idleThread;
      yield* fixture.world.dispatch("thread.set", { permissionMode: "manual" }, parent.id);
      // The user's own delegate under the parent may be broader than it.
      single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Wait.",
          overrides: { permissionMode: "bypassPermissions" },
          parent: { ref: parent.id },
        })).delegated,
      );
      const { wrapper } = yield* fixture.attachRunning(parent.id);
      // The TUI closes by itself, which is not counted as the user's detach.
      yield* wrapper.exited(0);
      yield* fixture.world.drain();
      expect(replies).toHaveLength(1);
      const reply = replies[0];
      expect(isRejection(reply) ? reply.error.message : reply).toContain(
        "Permission mode bypassPermissions is broader than manual",
      );
    }).pipe(Effect.scoped),
  );
});

describe("regent hooks test for the mode hooks", () => {
  it.effect("shows the attach as post-attach gave it, and the parent's for a child", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        here,
        world: { verbs, hooks, drain, query },
      } = yield* setupAttach({
        config: MODE_HOOKS,
      });
      const { thread: parent } = yield* idleThread;
      const child = single(
        (yield* verbs.human.delegate({
          where: { project: "alpha" },
          task: "Review it.",
          role: "general",
          parent: { ref: parent.id },
        })).delegated,
      );
      yield* drain();
      expect(fake.processes.some((p) => p.spec.threadId === child.thread.id)).toBe(true);
      const test = (event: Config.HookEvent, ref: string) =>
        query("hook.test", { project: "alpha", event, ref });

      // Nothing is attached yet, so there is no attach to show.
      const none = yield* rejected(test("post-attach", parent.id));
      expect(none.error.message).toMatch(/is not attached, so post-attach has no attach to show/);

      const terminal = here(parent.id, { origin: "block:origin" });
      yield* terminal.ready("block:tui");
      yield* terminal.started;
      yield* drain();
      const real = hooks.runs.find((run) => run.payload.event === "post-attach");
      expect(real).toBeDefined();
      const own = yield* test("post-attach", parent.id);
      expect(own.hooks[0]!.input).toMatchObject({ attach: real!.payload["attach"] });
      const followed = yield* test("post-parent-detach", child.thread.id);
      expect(followed.hooks[0]!.input).toMatchObject({
        parent: { id: parent.id },
        attach: { ...(real!.payload["attach"] as object), detachedBy: null },
      });
      const orphan = yield* rejected(test("post-parent-attach", parent.id));
      expect(orphan.error.message).toMatch(/has no parent, so post-parent-attach never runs/);
    }).pipe(Effect.scoped),
  );
});

describe("the follow-the-parent recipe", () => {
  /**
   * The recipe as the guide gives it: open the child beside its parent when the parent attaches,
   * if the child serves a Request; close it when the parent detaches, or its Request ends.
   */
  const follow = (socketPath: string) => (run: FakeHookRun) =>
    Effect.scoped(
      Effect.gen(function* () {
        const hook = yield* connect(socketPath, { hook: { credential: run.credential } });
        const child = run.payload.thread as unknown as {
          readonly id: string;
          readonly servedRequest: unknown;
        };
        const parentAttach = run.payload["attach"] as { readonly block: string | null };
        switch (run.payload.event) {
          case "post-parent-attach":
            if (child.servedRequest !== null) {
              yield* hook.dispatch(
                ThreadAttach,
                parentAttach.block === null ? {} : { origin: parentAttach.block },
                { threadId: child.id },
              );
            }
            return OK;
          case "post-parent-detach":
          case "post-request-end":
            yield* hook.dispatch(ThreadDetach, {}, { threadId: child.id });
            return OK;
          default:
            return OK;
        }
      }),
    ).pipe(Effect.orDie);

  /** The user opens a parent whose child is mid-turn on its Request: the recipe opens the child too. */
  const childFollows = Effect.gen(function* () {
    const fixture = yield* setupAttach({
      config: [
        '[hooks.post-parent-attach]\nfollow = ["follow-parent"]',
        '[hooks.post-parent-detach]\nfollow = ["follow-parent"]',
        '[hooks.post-request-end]\nfollow = ["follow-parent"]',
      ].join("\n"),
      driver: {
        holdInterrupts: true,
      },
    });
    const {
      fake,
      idleThread,
      attachRunning,
      wrapperFor,
      world: { layout, regent, verbs, hooks, drain },
    } = fixture;
    hooks.play(follow(fixture.world.socketPath));
    const { thread: parent } = yield* idleThread;
    const child = single(
      (yield* verbs.human.delegate({
        where: { project: "alpha" },
        task: "Review it.",
        role: "general",
        parent: { ref: parent.id },
      })).delegated,
    );
    yield* drain();
    const childProcess = fake.processes.find((p) => p.spec.threadId === child.thread.id)!;
    yield* childProcess.startTurn;
    yield* childProcess.handled;
    yield* drain();
    expect((yield* regent.show(child.thread.id)).servedRequest).not.toBeNull();

    // The child opens beside the parent, without taking focus, once its headless turn reaches
    // a tool boundary.
    const seen = yield* Queue.unbounded<PeekEvent>();
    yield* regent.peek(child.thread.id).pipe(
      Stream.runForEach((event) => Queue.offer(seen, event)),
      Effect.forkScoped,
    );
    // The peek's first event shows it is subscribed.
    yield* Queue.take(seen);
    const parentTui = yield* attachRunning(parent.id);
    yield* Stream.fromQueue(seen).pipe(
      Stream.filter((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
      Stream.runHead,
    );
    yield* childProcess.activity({ kind: "tool-ended", tool: "bash", isError: false });
    yield* childProcess.interrupted(1);
    yield* childProcess.endTurn("interrupted", "Halfway through.");
    yield* childProcess.ackInterrupt;
    yield* layout.opened(2);
    expect(layout.opens[1]!.request).toMatchObject({
      thread: { id: child.thread.id },
      origin: { block: "block:test" },
      parent: { id: parent.id, block: "block:test" },
      requestedBy: "hook:follow",
      focus: false,
    });
    const childTui = wrapperFor(layout.opens[1]!.request);
    const tui = yield* childTui.ready("block:child");
    yield* childTui.started;
    return { fixture, parent, child: child.thread, childProcess, parentTui, childTui, tui };
  });

  /** Nothing focused, and no hook of the recipe failed. */
  const quietly = (fixture: Effect.Success<typeof childFollows>["fixture"]) =>
    Effect.gen(function* () {
      expect(fixture.world.layout.focuses).toEqual([]);
      const failed = (yield* fixture.world.regent.attention()).filter(
        (item) => item.kind === "hook-failed",
      );
      expect(failed).toEqual([]);
    });

  it.effect("opens a working child beside its parent, and closes it with the parent", () =>
    Effect.gen(function* () {
      const { fixture, parent, child, childProcess, parentTui, childTui } = yield* childFollows;
      const {
        fake,
        world: { regent, drain },
      } = fixture;

      // The user closes the parent: the child closes too, and its turn continues headless.
      yield* parentTui.wrapper.exited(0);
      expect(yield* childTui.instruction).toEqual({ instruction: "close" });
      yield* childTui.exited(129);
      yield* drain();
      expect((yield* regent.show(child.id)).mode).toBe("headless");
      expect(
        fake.processes.some(
          (p) => p.spec.threadId === child.id && p !== childProcess && p.prompts.length > 0,
        ),
      ).toBe(true);
      expect((yield* regent.show(parent.id)).mode).toBe("headless");
      yield* quietly(fixture);
    }).pipe(Effect.scoped),
  );

  it.effect("closes the child when its Request ends, and leaves the parent open", () =>
    Effect.gen(function* () {
      const { fixture, parent, child, childTui, tui } = yield* childFollows;
      const {
        loadExtension,
        world: { regent, drain },
      } = fixture;

      // The child finishes its turn in the TUI, which Replies and ends the Request.
      const pi = loadExtension(childTui.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });
      yield* drain();
      yield* waitOutsideDaemon(
        "the pi extension receives the continued turn",
        () => pi.sent.length === 1,
      );
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* pi.settles();
      expect(yield* childTui.instruction).toEqual({ instruction: "close" });
      yield* childTui.exited(129);
      yield* drain();
      expect((yield* regent.show(child.id)).mode).toBe("headless");
      expect((yield* regent.show(parent.id)).attach?.status).toBe("running");
      yield* quietly(fixture);
    }).pipe(Effect.scoped),
  );
});
