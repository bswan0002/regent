/**
 * The Mode Hooks (#177, ADR-0015) at the Daemon socket: `post-attach` and `post-detach` for the
 * Thread whose TUI opened or closed, `post-parent-attach` and `post-parent-detach` for each of its
 * Children, and the follow-the-Parent recipe built from them. The fake Hook runner records each
 * payload and plays a Hook's `regent` calls with its credential; `here` plays the wrapper.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

describe("the Mode Hooks", () => {
  it.effect("post-attach and post-detach run with the Attach's requestedBy and Origin", () =>
    Effect.gen(function* () {
      const { verbs, idleThread, here, hooks, drain } = yield* setupAttach({ config: MODE_HOOKS });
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
          requestedBy: "ben",
          origin: "block:origin",
          block: "block:tui",
        },
        depth: 0,
      });

      yield* verbs.ben.detach({ thread: { ref: thread.id } });
      yield* terminal.instruction;
      yield* terminal.exited(129);
      const detached = yield* hooks.next;
      expect(detached.payload).toMatchObject({
        event: "post-detach",
        thread: { id: thread.id, mode: "headless", attach: null },
        attach: {
          id: terminal.attachId,
          requestedBy: "ben",
          origin: "block:origin",
          block: "block:tui",
          detachedBy: "ben",
        },
        depth: 0,
      });
      // A Thread with no Children runs no parent Hooks.
      yield* drain();
      expect(hooks.runs.map((run) => run.payload.event)).toEqual(["post-attach", "post-detach"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a Parent's Attach and Detach run the parent Hooks for each Child", () =>
    Effect.gen(function* () {
      const { fake, verbs, idleThread, attachRunning, hooks, drain } = yield* setupAttach({
        config: MODE_HOOKS,
      });
      const { thread: parent } = yield* idleThread;
      const children = [];
      for (const task of ["Review it.", "Test it."]) {
        const child = single(
          (yield* verbs.ben.delegate({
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
          attach: { requestedBy: "ben", block: "block:test" },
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
        attach: { requestedBy: "ben", detachedBy: null },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a Hook's Attach and Detach run their Hooks one causation step deeper", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({
        config: [
          '[hooks.post-create]\nopen = ["open"]',
          '[hooks.post-attach]\nclose = ["close"]',
          '[hooks]\npost-detach = ["detached"]',
        ].join("\n"),
      });
      // The Thread has a session to Attach only after its first turn.
      const gate = yield* Deferred.make<void>();
      fixture.hooks.play((run) =>
        run.payload.event === "post-detach"
          ? Effect.succeed(OK)
          : Effect.scoped(
              Effect.gen(function* () {
                yield* Deferred.await(gate);
                const hook = yield* connect(fixture.socketPath, {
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
      yield* fixture.layout.opened(1);
      const wrapper = fixture.wrapperFor(fixture.layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      // post-create's Hook Attached it (depth 1); post-attach's Hook closes it (depth 2).
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      yield* wrapper.exited(129);
      yield* fixture.drain();
      const runs = fixture.hooks.runs;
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

describe("the Mode Hooks' Permission cap (#187)", () => {
  it.effect("a parent Hook is capped at the Parent's mode, whose TUI closed, not the Child's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({
        config: '[hooks]\npost-parent-detach = ["parent-detached"]',
      });
      const replies: Array<unknown> = [];
      fixture.hooks.play((run) =>
        Effect.scoped(
          Effect.gen(function* () {
            const hook = yield* connect(fixture.socketPath, {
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
      yield* fixture.dispatch("thread.set", { permissionMode: "manual" }, parent.id);
      // Ben's own Delegate under the Parent may be broader than it.
      single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Wait.",
          overrides: { permissionMode: "bypassPermissions" },
          parent: { ref: parent.id },
        })).delegated,
      );
      const { wrapper } = yield* fixture.attachRunning(parent.id);
      // The TUI closes by itself, which is not counted as Ben's Detach.
      yield* wrapper.exited(0);
      yield* fixture.drain();
      expect(replies).toHaveLength(1);
      const reply = replies[0];
      expect(isRejection(reply) ? reply.error.message : reply).toContain(
        "Permission mode bypassPermissions is broader than manual",
      );
    }).pipe(Effect.scoped),
  );
});

describe("regent hooks test for the Mode Hooks", () => {
  it.effect("shows the Attach as post-attach gave it, and the Parent's for a Child", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, idleThread, here, hooks, drain } = yield* setupAttach({
        config: MODE_HOOKS,
      });
      const { thread: parent } = yield* idleThread;
      const child = single(
        (yield* verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Review it.",
          role: "general",
          parent: { ref: parent.id },
        })).delegated,
      );
      yield* drain();
      expect(fake.processes.some((p) => p.spec.threadId === child.thread.id)).toBe(true);
      const test = (event: Config.HookEvent, ref: string) =>
        regent.query("hook.test", { project: "alpha", event, ref });

      // Nothing is Attached yet, so there is no Attach to show.
      const none = yield* rejected(test("post-attach", parent.id));
      expect(none.error.message).toMatch(/is not Attached, so post-attach has no Attach to show/);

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
      expect(orphan.error.message).toMatch(/has no Parent, so post-parent-attach never runs/);
    }).pipe(Effect.scoped),
  );
});

describe("the follow-the-Parent recipe", () => {
  /**
   * The recipe as the guide gives it: open the Child beside its Parent when the Parent Attaches,
   * if the Child serves a Request; close it when the Parent Detaches, or its Request ends.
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

  /** Ben opens a Parent whose Child is mid-turn on its Request: the recipe opens the Child too. */
  const childFollows = Effect.gen(function* () {
    const fixture = yield* setupAttach({
      holdInterrupts: true,
      config: [
        '[hooks.post-parent-attach]\nfollow = ["follow-parent"]',
        '[hooks.post-parent-detach]\nfollow = ["follow-parent"]',
        '[hooks.post-request-end]\nfollow = ["follow-parent"]',
      ].join("\n"),
    });
    const { fake, layout, regent, verbs, idleThread, attachRunning, wrapperFor, hooks, drain } =
      fixture;
    hooks.play(follow(fixture.socketPath));
    const { thread: parent } = yield* idleThread;
    const child = single(
      (yield* verbs.ben.delegate({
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

    // The Child opens beside the Parent, without taking focus, once its Headless turn reaches
    // a tool boundary.
    const seen = yield* Queue.unbounded<PeekEvent>();
    yield* regent.peek(child.thread.id).pipe(
      Stream.runForEach((event) => Queue.offer(seen, event)),
      Effect.forkScoped,
    );
    // The Peek's first event shows it is subscribed.
    yield* Queue.take(seen);
    const parentTui = yield* attachRunning(parent.id);
    const awaiting = yield* Stream.fromQueue(seen).pipe(
      Stream.filter((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
      Stream.runHead,
    );
    expect(Option.isSome(awaiting)).toBe(true);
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

  /** Nothing focused, and no Hook of the recipe failed. */
  const quietly = (fixture: Effect.Success<typeof childFollows>["fixture"]) =>
    Effect.gen(function* () {
      expect(fixture.layout.focuses).toEqual([]);
      const failed = (yield* fixture.regent.attention).filter(
        (item) => item.kind === "hook-failed",
      );
      expect(failed).toEqual([]);
    });

  it.effect("opens a working Child beside its Parent, and closes it with the Parent", () =>
    Effect.gen(function* () {
      const { fixture, parent, child, childProcess, parentTui, childTui } = yield* childFollows;
      const { fake, regent, drain } = fixture;

      // Ben closes the Parent: the Child closes too, and its turn continues Headless.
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

  it.effect("closes the Child when its Request ends, and leaves the Parent open", () =>
    Effect.gen(function* () {
      const { fixture, parent, child, childTui, tui } = yield* childFollows;
      const { regent, loadExtension, drain } = fixture;

      // The Child finishes its turn in the TUI, which Replies and ends the Request.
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
