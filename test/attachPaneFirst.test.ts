/**
 * The attach layout runs at once (#501): its wrapper waits in the pane for the handoff, where
 * Ctrl-C (`attach.hurry`) stops the headless turn now and closing the pane (`attach.cancel`) calls
 * the attach off. Driven over the daemon socket with a fake driver and a fake layout, as
 * `attach.test.ts` is.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { awaitingToolBoundary, setupAttach } from "./attachFixture.ts";

/**
 * A Thread whose headless turn runs a tool call, attached: the yield waits for its end. A layout
 * that fails may stand the yield down before it waits, so `waits: false` does not wait for that.
 */
const attachMidTool = (
  layoutDoes: (fixture: Effect.Success<ReturnType<typeof setupAttach>>) => void = () => {},
  waits = true,
) =>
  Effect.gen(function* () {
    const fixture = yield* setupAttach({
      driver: {
        holdInterrupts: true,
      },
    });
    const {
      fake,
      world: { layout, regent, verbs, drain },
    } = fixture;
    layoutDoes(fixture);
    const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
    yield* verbs.human.send({ to: { ref: thread.id }, body: "Watch the run." });
    yield* drain();
    const process = fake.latest;
    yield* process.startTurn;
    yield* process.activity({
      kind: "tool-started",
      tool: "bash",
      summary: "gh run watch 47390980498 --interval 30",
    });
    yield* process.handled;
    expect((yield* regent.show(thread.id)).turnState).toBe("working");
    const boundary = yield* awaitingToolBoundary(regent.peek(thread.id));
    expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
      outcome: "attaching",
      midTurn: true,
    });
    if (waits) yield* boundary;
    // The layout runs before the handoff: its pane opens while the tool call runs on.
    yield* layout.opened(1);
    expect(process.interrupts).toBe(0);
    const wrapper = fixture.wrapperFor(layout.opens[0]!.request);
    /** The attach's id, as the layout's `regent attach --here` learns it when it claims it. */
    const claimId = fixture.world
      .dispatch("thread.attach", { here: true }, thread.id)
      .pipe(Effect.map((claimed) => claimed.attachId!));
    return { ...fixture, thread, process, wrapper, claimId };
  });

describe("the attach layout runs at once", () => {
  it.effect("and Ctrl-C in its pane stops the tool call now, then opens the TUI", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        wrapper,
        claimId,
        world: { regent, dispatch, drain },
      } = yield* attachMidTool();
      // The wrapper claims the attach and waits for the handoff.
      const attachId = yield* claimId;
      const claiming = yield* wrapper.ready().pipe(Effect.forkScoped);
      expect((yield* regent.show(thread.id)).attach?.status).toBe("handoff");

      yield* dispatch("attach.hurry", { attachId }, thread.id);
      // No tool boundary came: the interrupt went out at once.
      yield* process.interrupted(1);
      yield* process.endTurn("interrupted", "Was watching the run.");
      yield* process.ackInterrupt;
      yield* Fiber.join(claiming);
      yield* wrapper.started;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.attach).toMatchObject({ status: "running" });
      // The turn the user stopped is continued in the TUI.
      expect(detail.recentTurns[0]).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("and closing its pane before the turn stops leaves the turn running headless", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        claimId,
        world: { regent, verbs, dispatch, drain },
      } = yield* attachMidTool();
      const attachId = yield* claimId;
      // A Message sent while the handoff waits is the TUI's, until the attach is called off.
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Then report back." });
      // The yield holds its effect running while it waits for the tool call to end.
      yield* drain({ held: 1 });
      expect(process.prompts).toHaveLength(1);

      yield* dispatch("attach.cancel", { attachId }, thread.id);
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.attach).toBeNull();
      expect(process.interrupts).toBe(0);
      // The tool call ends on its own, and so does the turn: nothing was lost.
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.endTurn("completed", "The run passed.");
      yield* process.handled;
      yield* drain();
      expect(process.interrupts).toBe(0);
      expect(fake.processes).toHaveLength(1);
      expect((yield* regent.show(thread.id)).recentTurns.at(-1)).toMatchObject({
        status: "completed",
      });
      // The Message waiting for the TUI goes to the headless process instead.
      expect(process.prompts.at(-1)).toMatch(/Then report back\./);
    }).pipe(Effect.scoped),
  );

  it.effect("and closing its pane hands the waiting Message to the turn still running", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        claimId,
        world: { verbs, dispatch, drain },
      } = yield* attachMidTool();
      const attachId = yield* claimId;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Then report back." });
      yield* drain({ held: 1 });
      expect(process.prompts).toHaveLength(1);

      // The attach is called off: the Message goes to the headless process at once, which
      // queues it behind the turn, and does not wait for the turn's end.
      yield* dispatch("attach.cancel", { attachId }, thread.id);
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toMatch(/Then report back\./);
      // The turn's end has nothing left to deliver.
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.endTurn("completed", "The run passed.");
      yield* process.handled;
      yield* drain();
      expect(process.prompts).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("and closing its pane leaves the running turn watched for silence", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        claimId,
        world: { regent, dispatch, drain },
      } = yield* attachMidTool();
      const attachId = yield* claimId;
      yield* dispatch("attach.cancel", { attachId }, thread.id);
      yield* drain();
      // The handoff cancelled the turn's silence watch; calling it off armed it again.
      yield* drain({ advance: true });
      expect(yield* regent.attention()).toContainEqual(
        expect.objectContaining({ kind: "turn-silent", threadId: thread.id }),
      );
      yield* process.endTurn("completed", "The run passed.");
      yield* process.handled;
      yield* drain();
    }).pipe(Effect.scoped),
  );

  it.effect("and closing its pane after the handoff resumes the stopped turn headless", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        claimId,
        world: { regent, dispatch, drain },
      } = yield* attachMidTool();
      const attachId = yield* claimId;
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.interrupted(1);
      yield* process.endTurn("interrupted", "Halfway through.");
      yield* process.ackInterrupt;
      yield* drain();
      expect((yield* regent.show(thread.id)).attach?.status).toBe("opening");

      // The wrapper that would start the TUI is gone, so the Thread resumes now.
      expect(yield* dispatch("attach.cancel", { attachId }, thread.id)).toMatchObject({
        outcome: "continued",
      });
      yield* drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts[0]).toMatch(/Halfway through\./);
    }).pipe(Effect.scoped),
  );

  it.effect("and a layout that fails while the turn runs fails the attach, leaving the turn", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        world: { regent, drain },
      } = yield* attachMidTool(({ world: { layout } }) => {
        layout.failWith = "float.sh exited with code 1: no block named block:gone";
      }, false);
      yield* drain();
      const [item, ...others] = yield* regent.attention();
      expect(others).toEqual([]);
      expect(item).toMatchObject({ kind: "attach-failed", threadId: thread.id });
      expect(item!.summary).toMatch(/TUI did not open: .*no block named block:gone/);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.attach).toBeNull();
      expect(process.interrupts).toBe(0);
      yield* process.endTurn("completed", "The run passed.");
      yield* process.handled;
      yield* drain();
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("and a layout that fails while a call waits on approval still stops the turn", () =>
    Effect.gen(function* () {
      const {
        fake,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        driver: {
          holdInterrupts: true,
        },
      });
      layout.failWith = "float.sh exited with code 1: no block named block:gone";
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Write the file." });
      yield* drain();
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.requestApproval({ requestId: "call-1", tool: "write", input: {} });
      yield* process.handled;
      yield* drain();
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      // The handoff superseded the approval, so the call can't go on: the yield stops the turn
      // whether or not the layout's failure reached it first, and the Thread resumes headless.
      yield* process.interrupted(1);
      yield* process.endTurn("interrupted", "Was about to write.");
      yield* process.ackInterrupt;
      yield* drain();
      const [item] = yield* regent.attention();
      expect(item).toMatchObject({ kind: "attach-failed", threadId: thread.id });
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts[0]).toMatch(/Was about to write\./);
    }).pipe(Effect.scoped),
  );

  it.effect("and a layout that fails after starting its wrapper leaves the attach to it", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        wrapper,
        world: { regent, drain },
      } = yield* attachMidTool(({ world: { layout, dispatch } }) => {
        // The layout starts `regent attach --here`, which claims the attach, then fails.
        layout.whileOpen = (request) =>
          dispatch("thread.attach", { here: true }, request.thread.id).pipe(
            Effect.asVoid,
            Effect.orDie,
          );
        layout.failWith = "float.sh exited with code 1: rex window move failed";
      });
      yield* drain({ held: 1 });
      expect(yield* regent.attention()).toEqual([]);
      expect((yield* regent.show(thread.id)).attach?.status).toBe("handoff");
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.interrupted(1);
      yield* process.endTurn("interrupted", "Halfway through.");
      yield* process.ackInterrupt;
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "running" });
    }).pipe(Effect.scoped),
  );

  it.effect("shows the running tool call in peek's snapshot", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        world: { regent, drain },
      } = yield* attachMidTool();
      const snapshot = yield* regent
        .peek(thread.id)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(snapshot).toMatchObject({
        type: "snapshot",
        tool: {
          tool: "bash",
          summary: "gh run watch 47390980498 --interval 30",
          startedAt: expect.any(Number),
        },
      });
      // The turn ends by itself, so the yield has nothing to stop.
      yield* process.endTurn("completed", "The run passed.");
      yield* drain();
    }).pipe(Effect.scoped),
  );
});
