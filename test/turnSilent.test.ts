/**
 * `turn-silent` (#385): a turn regent watches, with no driver event for too long, opens an
 * attention item; its next event or its end resolves it. Driven over the daemon socket, with fake
 * drivers playing the harness and the TestClock standing in for the wait.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { AttentionItemView } from "../src/attention/attention.ts";
import { setupAttach } from "./attachFixture.ts";
import { type CreateFixture, setupCreate, single } from "./createFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";

const MINUTE = 60_000;

const silentItems = (items: ReadonlyArray<AttentionItemView>) =>
  items.filter((item) => item.kind === "turn-silent");
const openSilent = (items: ReadonlyArray<AttentionItemView>) =>
  silentItems(items).filter((item) => item.resolvedAt === null);

const openedAt = (item: AttentionItemView) =>
  DateTime.toEpochMillis(DateTime.makeUnsafe(item.createdAt));

/** Plays a driver event, waits until the daemon has acted on it, and gives the time. */
const event = (
  fixture: { readonly drain: CreateFixture["world"]["drain"] },
  process: FakeProcess,
  played: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    yield* played;
    yield* process.handled;
    yield* fixture.drain();
    return yield* Clock.currentTimeMillis;
  });

/** A headless Thread in a turn the user's Message started, and when it started. */
const headlessTurn = (fixture: CreateFixture) =>
  Effect.gen(function* () {
    const { thread } = yield* fixture.world.verbs.human.create({ where: { project: "alpha" } });
    yield* fixture.world.verbs.human.send({ to: { ref: thread.id }, body: "Work quietly." });
    yield* fixture.world.drain();
    const process = yield* fixture.world.processOf(fixture.world.pi, thread.id);
    const startedAt = yield* event(fixture.world, process, process.startTurn);
    return { thread, process, startedAt };
  });

describe("turn-silent", () => {
  it.effect(
    "opens one item for a headless turn silent past the threshold, with the Request it serves",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate({ config: '[hooks]\npost-attention = ["told"]' });
        const spawned = single(
          yield* fixture.world.verbs.human.create({
            where: { project: "alpha" },
            task: "Work quietly.",
            name: "kid",
          }),
        );
        const process = yield* fixture.world.processOf(fixture.world.pi, spawned.thread.id);
        const startedAt = yield* event(fixture.world, process, process.startTurn);

        yield* TestClock.adjust("299 seconds");
        yield* fixture.world.drain();
        expect(silentItems(yield* fixture.world.regent.attention(true))).toEqual([]);

        // On through the Request's own stall watch, at 30 minutes: still one item.
        yield* fixture.world.drain({ advance: true });
        const items = silentItems(yield* fixture.world.regent.attention(true));
        expect(items).toHaveLength(1);
        const item = items[0]!;
        expect(openedAt(item)).toBe(startedAt + 5 * MINUTE);
        expect(item).toMatchObject({ threadId: spawned.thread.id, resolvedAt: null });
        expect(item.summary).toMatch(
          /^alpha:kid's turn \S+ has had no event from its harness for 5 minutes\.$/,
        );

        const told = fixture.world.hooks.runs.filter(
          (run) =>
            run.payload.event === "post-attention" &&
            (run.payload["attention"] as AttentionItemView).kind === "turn-silent",
        );
        expect(told).toHaveLength(1);
        expect(told[0]!.payload).toMatchObject({
          thread: { id: spawned.thread.id },
          attention: { summary: item.summary },
          request: { id: spawned.requestId, state: "open" },
        });
      }).pipe(Effect.scoped),
  );

  it.effect("streamed tokens postpone a silence watch and resolve a report without a final", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { process, startedAt } = yield* headlessTurn(fixture);
      yield* TestClock.adjust("4 minutes");
      yield* event(fixture.world, process, process.delta("answer", "First"));
      yield* TestClock.adjust("2 minutes");
      yield* event(fixture.world, process, process.delta("answer", " part"));
      expect(silentItems(yield* fixture.world.regent.attention(true))).toEqual([]);

      yield* fixture.world.drain({ advance: true });
      expect(openSilent(yield* fixture.world.regent.attention(true)).map(openedAt)).toEqual([
        startedAt + 11 * MINUTE,
      ]);
      const continuedAt = yield* event(fixture.world, process, process.delta("answer", " resumes"));
      expect(openSilent(yield* fixture.world.regent.attention(true))).toEqual([]);

      yield* fixture.world.drain({ advance: true });
      expect(openSilent(yield* fixture.world.regent.attention(true)).map(openedAt)).toEqual([
        continuedAt + 5 * MINUTE,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("counts from the latest event, which resolves the item, and opens again", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { process, startedAt } = yield* headlessTurn(fixture);

      // An event before the threshold starts the silence again.
      yield* TestClock.adjust("4 minutes");
      yield* event(fixture.world, process, process.activity({ kind: "text", text: "Thinking." }));
      yield* fixture.world.drain({ advance: true });
      const first = openSilent(yield* fixture.world.regent.attention(true));
      expect(first.map(openedAt)).toEqual([startedAt + 9 * MINUTE]);

      yield* TestClock.adjust("1 minute");
      const heardAt = yield* event(
        fixture.world,
        process,
        process.activity({ kind: "text", text: "Still here." }),
      );
      expect(openSilent(yield* fixture.world.regent.attention(true))).toEqual([]);
      expect(silentItems(yield* fixture.world.regent.attention(true))).toMatchObject([
        { id: first[0]!.id, resolution: "Its harness reported again." },
      ]);

      // The same turn's next silence opens it again.
      yield* fixture.world.drain({ advance: true });
      const again = openSilent(yield* fixture.world.regent.attention(true));
      expect(again.map(openedAt)).toEqual([heardAt + 5 * MINUTE]);
      expect(again[0]!.id).not.toBe(first[0]!.id);

      // The turn's end resolves it.
      yield* event(fixture.world, process, process.endTurn("completed", "Done."));
      expect(openSilent(yield* fixture.world.regent.attention(true))).toEqual([]);
      expect(silentItems(yield* fixture.world.regent.attention(true)).at(-1)).toMatchObject({
        id: again[0]!.id,
        resolution: "Its turn ended.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("waits the longer threshold while a tool runs, and names the tool", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({
        config: "turn_silent_after_seconds = 120\nturn_silent_tool_after_seconds = 600\n",
      });
      const { process } = yield* headlessTurn(fixture);
      const toolAt = yield* event(
        fixture.world,
        process,
        process.activity({ kind: "tool-started", tool: "bash", summary: "make test" }),
      );

      // Past the shorter threshold: nothing yet.
      yield* TestClock.adjust("9 minutes");
      yield* fixture.world.drain();
      expect(silentItems(yield* fixture.world.regent.attention(true))).toEqual([]);

      yield* fixture.world.drain({ advance: true });
      const items = openSilent(yield* fixture.world.regent.attention(true));
      expect(items.map(openedAt)).toEqual([toolAt + 10 * MINUTE]);
      expect(items[0]!.summary).toMatch(/for 10 minutes, while bash runs\.$/);

      // With the tool done, the shorter threshold applies again.
      const endedAt = yield* event(
        fixture.world,
        process,
        process.activity({ kind: "tool-ended", tool: "bash", isError: false }),
      );
      yield* fixture.world.drain({ advance: true });
      const next = openSilent(yield* fixture.world.regent.attention(true));
      expect(next.map(openedAt)).toEqual([endedAt + 2 * MINUTE]);
      expect(next[0]!.summary).toMatch(/for 2 minutes\.$/);
    }).pipe(Effect.scoped),
  );

  it.effect("looks again sooner once a running tool ends", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { process } = yield* headlessTurn(fixture);
      yield* TestClock.adjust("1 minute");
      yield* event(
        fixture.world,
        process,
        process.activity({ kind: "tool-started", tool: "bash", summary: "make test" }),
      );
      // The first watch runs at 5 minutes, and finds the tool running: it waits for 30.
      yield* TestClock.adjust("4 minutes");
      yield* fixture.world.drain();
      yield* TestClock.adjust("1 minute");
      const endedAt = yield* event(
        fixture.world,
        process,
        process.activity({ kind: "tool-ended", tool: "bash", isError: false }),
      );
      yield* fixture.world.drain({ advance: true });
      expect(openSilent(yield* fixture.world.regent.attention(true)).map(openedAt)).toEqual([
        endedAt + 5 * MINUTE,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a turn waiting on an approval to it, and watches again once answered", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { thread, process } = yield* headlessTurn(fixture);
      yield* event(
        fixture.world,
        process,
        process.requestApproval({ requestId: "toolu_1", tool: "Write", input: {} }),
      );
      const approvalId = (yield* fixture.regent.show(thread.id)).approvals[0]!.id;
      yield* TestClock.adjust("10 minutes");
      yield* fixture.world.drain();
      expect(silentItems(yield* fixture.world.regent.attention(true))).toEqual([]);

      yield* fixture.world.dispatch(
        "approval.answer",
        { approvalId, decision: "allow" },
        thread.id,
      );
      yield* fixture.world.drain();
      const answeredAt = yield* Clock.currentTimeMillis;
      expect(process.answers).toHaveLength(1);
      yield* fixture.world.drain({ advance: true });
      expect(openSilent(yield* fixture.world.regent.attention(true)).map(openedAt)).toEqual([
        answeredAt + 5 * MINUTE,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("resolves when the headless process exits", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { process } = yield* headlessTurn(fixture);
      yield* fixture.world.drain({ advance: true });
      expect(openSilent(yield* fixture.world.regent.attention(true))).toHaveLength(1);

      yield* process.exit(1);
      yield* process.released;
      yield* fixture.world.drain();
      expect(silentItems(yield* fixture.world.regent.attention(true))).toMatchObject([
        { resolution: "Its headless process exited." },
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("turn-silent and attached Threads", () => {
  it.effect("watches an attached Codex turn a delivery started, not one the user started", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        harness: "codex",
      });
      const { thread, process } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* drain();
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* drain();
      expect((yield* regent.show(thread.id)).attach?.status).toBe("running");

      // The user types in the TUI: their turn, which they watch.
      yield* event({ drain }, process, process.startTurnByHuman);
      yield* drain({ advance: true });
      expect(silentItems(yield* regent.attention())).toEqual([]);
      yield* event({ drain }, process, process.endTurn("completed", "Answered the user."));

      // A delivery's turn, which nobody watches but regent.
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Next task." });
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      // The attach's own watch is quiet, and the drain reaches the turn's watch past it (#443).
      const startedAt = yield* event({ drain }, process, process.startTurn);
      yield* drain({ advance: true });
      const items = silentItems(yield* regent.attention());
      expect(items).toMatchObject([{ threadId: thread.id }]);
      expect(items.map(openedAt)).toEqual([startedAt + 5 * MINUTE]);
    }).pipe(Effect.scoped),
  );

  it.effect("never watches an attached pi turn", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* drain();
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Work in the TUI." });
      yield* pi.received(1);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      yield* TestClock.adjust("30 minutes");
      yield* drain({ advance: true });
      expect(silentItems(yield* regent.attention())).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
