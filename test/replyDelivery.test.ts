/**
 * Reply delivery (#49): how a Request's ending reaches its requester. Steered into a running
 * turn where the Harness and Mode can steer, queued otherwise, delivered together with other
 * waiting endings, never spending the Wake budget, and sharing 16 KB inline per prompt (#145). Plus the
 * `request-stalled` Attention check. Driven over the Daemon socket, with fake pi Drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Config from "../src/config/Config.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { type DelegateFixture, setupDelegate, single } from "./delegateFixture.ts";

/** A pi Parent with a live process and Adapter. */
const piParent = (fixture: DelegateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: name }))
      .thread;
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
    return { thread, process, link };
  });

const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

const piTurn = (
  process: FakeProcess,
  text: string,
  outcome: "completed" | "interrupted" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn(outcome, text);
    yield* process.handled;
  });

/** The Parent delegates `count` tasks within its running turn; each Child gets its prompt. */
const delegateMany = (
  fixture: DelegateFixture,
  parent: Effect.Success<ReturnType<typeof piParent>>,
  tasks: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const children: Array<{ requestId: string; process: FakeProcess }> = [];
    for (const [index, task] of tasks.entries()) {
      const reply = yield* parent.link.delegate({ task, name: `child-${index + 1}` });
      const requestId = field(reply.text, "request_id")!;
      const child = yield* fixture.regent.show(`child-${index + 1}`);
      const process = yield* fixture.processOf(fixture.pi, child.id);
      expect(process.prompts).toHaveLength(1);
      children.push({ requestId, process });
    }
    return children;
  });

/** The Messages Children sent the Thread: here, only their Request endings. */
const endingsIn = (fixture: DelegateFixture, threadId: string) =>
  fixture.regent
    .show(threadId)
    .pipe(
      Effect.map((detail) =>
        detail.recentMessages.filter((message) => message.senderThreadId !== null),
      ),
    );

/**
 * The Parent's turn ends with Ben's Message on its way, so Replies with these bodies wait and go
 * out together after it, steered into the turn that starts or in the prompt after it ends.
 * Returns the Children and the one text that delivered both Replies.
 */
const twoRepliesTogether = (fixture: DelegateFixture, bodyA: string, bodyB: string) =>
  Effect.gen(function* () {
    const parent = yield* piParent(fixture);
    yield* parent.process.startTurn;
    const [a, b] = yield* delegateMany(fixture, parent, ["Task A.", "Task B."]);
    yield* parent.process.endTurn("completed", "Delegated.");
    yield* parent.process.handled;
    yield* fixture.verbs.ben.send({ to: { ref: parent.thread.id }, body: "Also check the tests." });
    yield* fixture.drain();
    expect(parent.process.prompts).toHaveLength(2);

    yield* piTurn(a!.process, bodyA);
    yield* piTurn(b!.process, bodyB);
    yield* fixture.drain();
    expect(yield* endingsIn(fixture, parent.thread.id)).toHaveLength(2);
    expect(parent.process.prompts).toHaveLength(2);

    yield* piTurn(parent.process, "Checked.");
    yield* fixture.drain();
    const delivered = [
      ...parent.process.prompts.slice(2),
      ...parent.process.steers.map((s) => s.text),
    ];
    expect(delivered).toHaveLength(1);
    return { a: a!, b: b!, text: delivered[0]! };
  });

describe("steer or queue", () => {
  it.effect("two Replies arriving together reach a busy pi Parent in one steer", () =>
    Effect.gen(function* () {
      // Each steer is read at once and then waits for `releaseSteer`, so a steer holds the
      // Parent's effects back until the test lets it go.
      const fixture = yield* setupDelegate({ pi: { echoSteersEarly: true } });
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      yield* parent.process.handled;
      const [a, b] = yield* delegateMany(fixture, parent, ["Task A.", "Task B."]);
      // Ben steers the running turn; its steer holds the Parent's effects.
      yield* fixture.verbs.ben.send({
        to: { ref: parent.thread.id },
        body: "Keep going.",
        mode: "steer",
      });
      yield* parent.process.steered(1);

      yield* piTurn(a!.process, "Result A.");
      yield* piTurn(b!.process, "Result B.");
      yield* fixture.drain({ held: 1 });
      expect(yield* endingsIn(fixture, parent.thread.id)).toHaveLength(2);
      expect(parent.process.steers).toHaveLength(1);
      yield* parent.process.releaseSteer;

      yield* parent.process.steered(2);
      // The Harness echoed the second steer as it got it.
      yield* parent.process.handled;
      yield* fixture.drain({ held: 1 });
      yield* parent.process.releaseSteer;
      yield* fixture.drain();
      expect(parent.process.steers).toHaveLength(2);
      const steered = parent.process.steers[1]!.text;
      expect(steered).toContain("2 Messages arrived");
      expect(steered).toContain(`replied to your Request ${a!.requestId} ("Task A.")`);
      expect(steered).toContain("Result A.");
      expect(steered).toContain(`replied to your Request ${b!.requestId} ("Task B.")`);
      expect(steered).toContain("Result B.");
      const endings = yield* endingsIn(fixture, parent.thread.id);
      expect(endings.map((ending) => [ending.outcome, ending.status])).toEqual([
        ["steered", "delivered"],
        ["steered", "delivered"],
      ]);
      // No new prompt: the Replies went into the running turn.
      expect(parent.process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("Replies to a Parent with no turn running yet wait, and go out together", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { text } = yield* twoRepliesTogether(fixture, "Result A.", "Result B.");
      expect(text).toContain("2 Messages arrived");
      expect(text).toContain("Result A.");
      expect(text).toContain("Result B.");
    }).pipe(Effect.scoped),
  );

  it.effect("a Reply to an idle Parent Wakes it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      const [a] = yield* delegateMany(fixture, parent, ["Task A."]);
      yield* parent.process.endTurn("completed", "Delegated.");
      yield* parent.process.handled;
      yield* piTurn(a!.process, "Result A.");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Result A.");
      expect(parent.process.steers).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the Wake budget", () => {
  it.effect("a Reply reaches a Parent whose budget is spent, past the Messages it holds", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      const [a] = yield* delegateMany(fixture, parent, ["Task A."]);
      yield* parent.process.endTurn("completed", "Delegated.");
      yield* parent.process.handled;
      // Another Thread spends the Parent's one Wake, then sends a Message the budget holds.
      const other = (yield* fixture.verbs.ben.create({
        where: { project: "alpha" },
        name: "other",
      })).thread;
      const otherProcess = yield* fixture.wake(fixture.pi, other.id);
      const otherLink = yield* fixture.linkOf(otherProcess);
      yield* otherLink.send({ to: "lead", body: "First." });
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      yield* piTurn(parent.process, "Read it.");
      yield* otherLink.send({ to: "lead", body: "Second." });
      yield* fixture.drain();
      expect((yield* fixture.regent.show(parent.thread.id)).heldCount).toBe(1);

      yield* piTurn(a!.process, "Result A.");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(3);
      expect(parent.process.prompts[2]).toContain("Result A.");
      expect(parent.process.prompts[2]).not.toContain("Second.");
      const detail = yield* fixture.regent.show(parent.thread.id);
      expect(detail.wakeBudgetLeft).toBe(0);
      expect(detail.heldCount).toBe(1);
    }).pipe(Effect.scoped),
  );
});

describe("the inline cap", () => {
  it.effect("a Reply over 16 KB is truncated in the prompt and whole in regent_request", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      const [a] = yield* delegateMany(fixture, parent, ["Task A."]);
      yield* parent.process.endTurn("completed", "Delegated.");
      yield* parent.process.handled;
      const long = "y".repeat(20_000);
      yield* piTurn(a!.process, long);
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      const prompt = parent.process.prompts[1]!;
      expect(prompt).toContain("y".repeat(16_000));
      expect(prompt).not.toContain("y".repeat(16_001));
      expect(prompt).toContain(`regent_request with request_id ${a!.requestId}`);
      const full = yield* parent.link.request({ request_id: a!.requestId });
      expect(full.text).toContain(long);
    }).pipe(Effect.scoped),
  );

  it.effect("two long Replies delivered together each keep a fair part inline", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      // The very long one arrives first; it once took the whole 16 KB and left a bare pointer.
      const { a, b, text } = yield* twoRepliesTogether(
        fixture,
        "y".repeat(30_000),
        "z".repeat(10_000),
      );
      expect(text).toContain("2 Messages arrived");
      for (const [char, request] of [
        ["y", a],
        ["z", b],
      ] as const) {
        expect(text).toContain(`${char.repeat(8_000)}\n\n[regent: Truncated`);
        expect(text).not.toContain(char.repeat(8_001));
        expect(text).toContain(`regent_request with request_id ${request.requestId}.`);
      }
      expect(text).toContain("shared by the 2 in it");
    }).pipe(Effect.scoped),
  );
});

const stalledItems = (fixture: DelegateFixture) =>
  fixture.regent
    .attention()
    .pipe(Effect.map((items) => items.filter((item) => item.kind === "request-stalled")));

/**
 * Moves the clock a minute at a time until a `request-stalled` item opens. The check is a Daemon
 * fiber on a one-minute sleep, outside the outbox, so no drain waits for it: a check that misses
 * a step runs at the next, and an item opens late, never early. #343 puts the check in the outbox.
 */
const untilStalled = (fixture: DelegateFixture) =>
  Effect.gen(function* () {
    for (let minute = 0; minute < 200; minute++) {
      const items = yield* stalledItems(fixture);
      if (items.length > 0) return items;
      yield* TestClock.adjust("1 minute");
      yield* fixture.drain();
    }
    return yield* Effect.die(new Error("No request-stalled item opened in 200 minutes"));
  });

/** Delegates `task` from Ben; the Child's turn is cut off, leaving it idle with no Reply. */
const cutOffDelegate = (fixture: DelegateFixture, task: string) =>
  Effect.gen(function* () {
    const delegated = single(
      (yield* fixture.verbs.ben.delegate({ where: { project: "alpha" }, task })).delegated,
    );
    const process = yield* fixture.processOf(fixture.pi, delegated.thread.id);
    expect(process.prompts).toHaveLength(1);
    yield* piTurn(process, "Half.", "interrupted");
    const request = yield* fixture.regent.request(delegated.requestId);
    return { thread: delegated.thread, createdAt: request.createdAt };
  });

/**
 * Moves the clock `minutes` a minute at a time, as `untilStalled` does, and asserts that no
 * `request-stalled` item has opened after each step.
 */
const stepWithNoneStalled = (fixture: DelegateFixture, minutes: number) =>
  Effect.gen(function* () {
    for (let minute = 0; minute < minutes; minute++) {
      yield* TestClock.adjust("1 minute");
      yield* fixture.drain();
      expect(yield* stalledItems(fixture)).toEqual([]);
    }
  });

describe("request-stalled", () => {
  it.effect(
    "opens for an idle responder past the threshold, and resolves when it starts a turn",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
        const stalled = single(
          (yield* fixture.verbs.ben.delegate({ where: { project: "alpha" }, task: "Stall here." }))
            .delegated,
        );
        const stalledProcess = yield* fixture.processOf(fixture.pi, stalled.thread.id);
        expect(stalledProcess.prompts).toHaveLength(1);
        // Cut off: no Reply, and the responder is idle with nothing holding it.
        yield* piTurn(stalledProcess, "Half.", "interrupted");
        const busy = single(
          (yield* fixture.verbs.ben.delegate({
            where: { project: "alpha" },
            task: "Keep working.",
          })).delegated,
        );
        const busyProcess = yield* fixture.processOf(fixture.pi, busy.thread.id);
        expect(busyProcess.prompts).toHaveLength(1);
        yield* busyProcess.startTurn;
        yield* busyProcess.handled;

        const items = yield* untilStalled(fixture);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          threadId: stalled.thread.id,
          resolvedAt: null,
          summary: expect.stringContaining(stalled.requestId),
        });
        expect(items[0]!.summary).toContain("Stall here.");

        // The fake clock ran past the idle timeout, so Ben's Message may start a new process.
        yield* fixture.verbs.ben.send({ to: { ref: stalled.thread.id }, body: "Go on." });
        const resumed = yield* fixture.processOf(fixture.pi, stalled.thread.id);
        expect(resumed.prompts).toContain("Go on.");
        yield* resumed.startTurn;
        yield* resumed.handled;
        yield* fixture.drain();
        const resolved = yield* stalledItems(fixture);
        expect(resolved).toHaveLength(1);
        expect(resolved[0]!.resolvedAt).not.toBeNull();
        expect(resolved[0]!.resolution).toContain("started a turn");
      }).pipe(Effect.scoped),
  );

  it.effect("opens once the Request is request_attention_after_seconds old, not before", () =>
    Effect.gen(function* () {
      const thresholdMinutes = 10;
      const fixture = yield* setupDelegate({
        config: `request_attention_after_seconds = ${thresholdMinutes * 60}\n`,
      });
      const older = yield* cutOffDelegate(fixture, "Older.");
      yield* stepWithNoneStalled(fixture, thresholdMinutes - 1);
      // It reaches the threshold 9 minutes after the older one, so a check that runs late skips it.
      yield* cutOffDelegate(fixture, "Younger.");

      // The check that opened the item saw the older Request at least the threshold old, and
      // younger than the default, so the configured threshold applied.
      const items = yield* untilStalled(fixture);
      expect(items.map((item) => item.threadId)).toEqual([older.thread.id]);
      const age = Date.parse(items[0]!.createdAt) - Date.parse(older.createdAt);
      expect(age).toBeGreaterThanOrEqual(thresholdMinutes * 60_000);
      expect(age).toBeLessThan(Config.DEFAULT_SETTINGS.requestAttentionAfterSeconds * 1000);
    }).pipe(Effect.scoped),
  );

  it.effect("does not open while the responder waits on its own Delegate", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
      const holding = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Delegate onward.",
          name: "mid",
        })).delegated,
      );
      const midProcess = yield* fixture.processOf(fixture.pi, holding.thread.id);
      expect(midProcess.prompts).toHaveLength(1);
      const midLink = yield* fixture.linkOf(midProcess);
      yield* midProcess.startTurn;
      yield* midLink.delegate({ task: "Leaf work.", name: "leaf" });
      yield* midProcess.endTurn("completed", "Asked leaf.");
      yield* midProcess.handled;
      const leaf = yield* fixture.regent.show("leaf");
      const leafProcess = yield* fixture.processOf(fixture.pi, leaf.id);
      expect(leafProcess.prompts).toHaveLength(1);
      // The leaf is cut off and idle: its Request stalls. mid waits on it, so mid's does not.
      yield* piTurn(leafProcess, "Half.", "interrupted");

      const items = yield* untilStalled(fixture);
      expect(items.map((item) => item.threadId)).toEqual([leaf.id]);
    }).pipe(Effect.scoped),
  );

  it.effect("resolves when the Request ends", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
      const stalled = single(
        (yield* fixture.verbs.ben.delegate({ where: { project: "alpha" }, task: "Stall here." }))
          .delegated,
      );
      const process = yield* fixture.processOf(fixture.pi, stalled.thread.id);
      expect(process.prompts).toHaveLength(1);
      yield* piTurn(process, "Half.", "interrupted");
      yield* untilStalled(fixture);
      yield* fixture.regent.archive(stalled.thread.id);
      yield* fixture.drain();
      const items = yield* stalledItems(fixture);
      expect(items).toHaveLength(1);
      expect(items[0]!.resolvedAt).not.toBeNull();
      expect(items[0]!.resolution).toContain("ended");
    }).pipe(Effect.scoped),
  );
});
