/**
 * Reply delivery (#49): how a Request's ending reaches its requester. Steered into a running
 * turn where the harness and mode can steer, queued otherwise, delivered together with other
 * waiting endings, never spending the Wake budget, and sharing 16 KB inline per prompt (#145). Plus the
 * `request-stalled` attention check. Driven over the daemon socket, with fake pi drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Config from "../src/config/Config.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { type DelegateFixture, setupDelegate, single } from "./delegateFixture.ts";

/** A pi parent with a live process and adapter. */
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

/** The parent delegates `count` tasks within its running turn; each child gets its prompt. */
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
      const process = yield* fixture.world.processOf(fixture.world.pi, child.id);
      expect(process.prompts).toHaveLength(1);
      children.push({ requestId, process });
    }
    return children;
  });

/** The Messages children sent the Thread: here, only their Request endings. */
const endingsIn = (fixture: DelegateFixture, threadId: string) =>
  fixture.regent
    .show(threadId)
    .pipe(
      Effect.map((detail) =>
        detail.recentMessages.filter((message) => message.senderThreadId !== null),
      ),
    );

/**
 * The parent's turn ends with the user's Message on its way, so Replies with these bodies wait and go
 * out together after it, steered into the turn that starts or in the prompt after it ends.
 * Returns the children and the one text that delivered both Replies.
 */
const twoRepliesTogether = (fixture: DelegateFixture, bodyA: string, bodyB: string) =>
  Effect.gen(function* () {
    const parent = yield* piParent(fixture);
    yield* parent.process.startTurn;
    const [a, b] = yield* delegateMany(fixture, parent, ["Task A.", "Task B."]);
    yield* parent.process.endTurn("completed", "Delegated.");
    yield* parent.process.handled;
    yield* fixture.world.verbs.human.send({
      to: { ref: parent.thread.id },
      body: "Also check the tests.",
    });
    yield* fixture.world.drain();
    expect(parent.process.prompts).toHaveLength(2);

    yield* piTurn(a!.process, bodyA);
    yield* piTurn(b!.process, bodyB);
    yield* fixture.world.drain();
    expect(yield* endingsIn(fixture, parent.thread.id)).toHaveLength(2);
    expect(parent.process.prompts).toHaveLength(2);

    yield* piTurn(parent.process, "Checked.");
    yield* fixture.world.drain();
    const delivered = [
      ...parent.process.prompts.slice(2),
      ...parent.process.steers.map((s) => s.text),
    ];
    expect(delivered).toHaveLength(1);
    return { a: a!, b: b!, text: delivered[0]! };
  });

describe("steer or queue", () => {
  it.effect("two Replies arriving together reach a busy pi parent in one steer", () =>
    Effect.gen(function* () {
      // Each steer is read at once and then waits for `releaseSteer`, so a steer holds the
      // parent's effects back until the test lets it go.
      const fixture = yield* setupDelegate({ pi: { echoSteersEarly: true } });
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      yield* parent.process.handled;
      const [a, b] = yield* delegateMany(fixture, parent, ["Task A.", "Task B."]);
      // The user steers the running turn; its steer holds the parent's effects.
      yield* fixture.world.verbs.human.send({
        to: { ref: parent.thread.id },
        body: "Keep going.",
        mode: "steer",
      });
      yield* parent.process.steered(1);

      yield* piTurn(a!.process, "Result A.");
      yield* piTurn(b!.process, "Result B.");
      yield* fixture.world.drain({ held: 1 });
      expect(yield* endingsIn(fixture, parent.thread.id)).toHaveLength(2);
      expect(parent.process.steers).toHaveLength(1);
      yield* parent.process.releaseSteer;

      yield* parent.process.steered(2);
      // The harness echoed the second steer as it got it.
      yield* parent.process.handled;
      yield* fixture.world.drain({ held: 1 });
      yield* parent.process.releaseSteer;
      yield* fixture.world.drain();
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

  it.effect("Replies to a parent with no turn running yet wait, and go out together", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { text } = yield* twoRepliesTogether(fixture, "Result A.", "Result B.");
      expect(text).toContain("2 Messages arrived");
      expect(text).toContain("Result A.");
      expect(text).toContain("Result B.");
    }).pipe(Effect.scoped),
  );

  it.effect("a Reply to an idle parent wakes it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      const [a] = yield* delegateMany(fixture, parent, ["Task A."]);
      yield* parent.process.endTurn("completed", "Delegated.");
      yield* parent.process.handled;
      yield* piTurn(a!.process, "Result A.");
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Result A.");
      expect(parent.process.steers).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the Wake budget", () => {
  it.effect("a Reply reaches a parent whose budget is spent, past the Messages it holds", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      const [a] = yield* delegateMany(fixture, parent, ["Task A."]);
      yield* parent.process.endTurn("completed", "Delegated.");
      yield* parent.process.handled;
      // Another Thread spends the parent's one wake, then sends a Message the budget holds.
      const other = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "other",
      })).thread;
      const otherProcess = yield* fixture.world.wake(fixture.world.pi, other.id);
      const otherLink = yield* fixture.world.linkOf(otherProcess);
      yield* otherLink.send({ to: "lead", body: "First." });
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      yield* piTurn(parent.process, "Read it.");
      yield* otherLink.send({ to: "lead", body: "Second." });
      yield* fixture.world.drain();
      expect((yield* fixture.regent.show(parent.thread.id)).heldCount).toBe(1);

      yield* piTurn(a!.process, "Result A.");
      yield* fixture.world.drain();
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
      yield* fixture.world.drain();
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
  fixture.world.regent
    .attention(true)
    .pipe(Effect.map((items) => items.filter((item) => item.kind === "request-stalled")));

/** Delegates `task` from the user; the child's turn is cut off, leaving it idle with no Reply. */
const cutOffDelegate = (fixture: DelegateFixture, task: string) =>
  Effect.gen(function* () {
    const delegated = single(
      (yield* fixture.world.verbs.human.delegate({ where: { project: "alpha" }, task })).delegated,
    );
    const process = yield* fixture.world.processOf(fixture.world.pi, delegated.thread.id);
    expect(process.prompts).toHaveLength(1);
    yield* piTurn(process, "Half.", "interrupted");
    const request = yield* fixture.regent.request(delegated.requestId);
    return { thread: delegated.thread, createdAt: request.createdAt };
  });

describe("request-stalled", () => {
  it.effect(
    "opens for an idle responder past the threshold, and resolves when it starts a turn",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
        const stalled = single(
          (yield* fixture.world.verbs.human.delegate({
            where: { project: "alpha" },
            task: "Stall here.",
          })).delegated,
        );
        const stalledProcess = yield* fixture.world.processOf(fixture.world.pi, stalled.thread.id);
        expect(stalledProcess.prompts).toHaveLength(1);
        // Cut off: no Reply, and the responder is idle with nothing holding it.
        yield* piTurn(stalledProcess, "Half.", "interrupted");
        const busy = single(
          (yield* fixture.world.verbs.human.delegate({
            where: { project: "alpha" },
            task: "Keep working.",
          })).delegated,
        );
        const busyProcess = yield* fixture.world.processOf(fixture.world.pi, busy.thread.id);
        expect(busyProcess.prompts).toHaveLength(1);
        yield* busyProcess.startTurn;
        yield* busyProcess.handled;

        // Each Request's watch first runs once it is the threshold old.
        yield* fixture.world.drain({ advance: true });
        const items = yield* stalledItems(fixture);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          threadId: stalled.thread.id,
          resolvedAt: null,
          summary: expect.stringContaining(stalled.requestId),
        });
        expect(items[0]!.summary).toContain("Stall here.");

        // The fake clock ran past the idle timeout, so the user's Message may start a new process.
        yield* fixture.world.verbs.human.send({ to: { ref: stalled.thread.id }, body: "Go on." });
        const resumed = yield* fixture.world.processOf(fixture.world.pi, stalled.thread.id);
        expect(resumed.prompts).toContain("Go on.");
        yield* resumed.startTurn;
        yield* resumed.handled;
        yield* fixture.world.drain();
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
      yield* TestClock.adjust(`${thresholdMinutes - 1} minutes`);
      yield* fixture.world.drain();
      expect(yield* stalledItems(fixture)).toEqual([]);
      const younger = yield* cutOffDelegate(fixture, "Younger.");

      // Each item opens at its Request's threshold to the millisecond: the configured one, not
      // the default.
      yield* fixture.world.drain({ advance: true });
      const items = yield* stalledItems(fixture);
      expect(items.map((item) => item.threadId)).toEqual([older.thread.id, younger.thread.id]);
      for (const [item, request] of [
        [items[0]!, older],
        [items[1]!, younger],
      ] as const) {
        expect(Date.parse(item.createdAt) - Date.parse(request.createdAt)).toBe(
          thresholdMinutes * 60_000,
        );
      }
      expect(thresholdMinutes * 60).not.toBe(Config.DEFAULT_SETTINGS.requestAttentionAfterSeconds);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "checks every minute past the threshold, for a responder busy when it was reached",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
        const delegated = single(
          (yield* fixture.world.verbs.human.delegate({
            where: { project: "alpha" },
            task: "Busy.",
          })).delegated,
        );
        const process = yield* fixture.world.processOf(fixture.world.pi, delegated.thread.id);
        yield* process.startTurn;
        yield* process.handled;
        // The watch runs at the threshold and finds the responder working.
        yield* fixture.world.drain({ advance: true });
        const request = yield* fixture.regent.request(delegated.requestId);
        const opened = Date.parse(request.createdAt);
        expect(yield* Clock.currentTimeMillis).toBe(opened + 600_000);
        expect(yield* stalledItems(fixture)).toEqual([]);

        // Cut off 30 seconds later: the next run, a minute after the first, opens the item.
        yield* TestClock.adjust("30 seconds");
        yield* process.endTurn("interrupted", "Half.");
        yield* process.handled;
        yield* fixture.world.drain({ advance: true });
        const items = yield* stalledItems(fixture);
        expect(items.map((item) => Date.parse(item.createdAt) - opened)).toEqual([660_000]);
      }).pipe(Effect.scoped),
  );

  it.effect("does not open while the responder waits on its own delegate", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
      const holding = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Delegate onward.",
          name: "mid",
        })).delegated,
      );
      const midProcess = yield* fixture.world.processOf(fixture.world.pi, holding.thread.id);
      expect(midProcess.prompts).toHaveLength(1);
      const midLink = yield* fixture.world.linkOf(midProcess);
      yield* midProcess.startTurn;
      yield* midLink.delegate({ task: "Leaf work.", name: "leaf" });
      yield* midProcess.endTurn("completed", "Asked leaf.");
      yield* midProcess.handled;
      const leaf = yield* fixture.regent.show("leaf");
      const leafProcess = yield* fixture.world.processOf(fixture.world.pi, leaf.id);
      expect(leafProcess.prompts).toHaveLength(1);
      // The leaf is cut off and idle: its Request stalls. mid waits on it, so mid's does not.
      yield* piTurn(leafProcess, "Half.", "interrupted");

      yield* fixture.world.drain({ advance: true });
      const items = yield* stalledItems(fixture);
      expect(items.map((item) => item.threadId)).toEqual([leaf.id]);
    }).pipe(Effect.scoped),
  );

  it.effect("resolves when the Request ends", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
      const stalled = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Stall here.",
        })).delegated,
      );
      const process = yield* fixture.world.processOf(fixture.world.pi, stalled.thread.id);
      expect(process.prompts).toHaveLength(1);
      yield* piTurn(process, "Half.", "interrupted");
      yield* fixture.world.drain({ advance: true });
      expect(yield* stalledItems(fixture)).toHaveLength(1);
      yield* fixture.world.regent.archive(stalled.thread.id);
      yield* fixture.world.drain();
      const items = yield* stalledItems(fixture);
      expect(items).toHaveLength(1);
      expect(items[0]!.resolvedAt).not.toBeNull();
      expect(items[0]!.resolution).toContain("ended");
    }).pipe(Effect.scoped),
  );
});
