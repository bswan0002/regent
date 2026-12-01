/**
 * Reply delivery (#49): how a Request's ending reaches its requester. Steered into a running
 * turn where the Harness and Mode can steer, queued otherwise, delivered together with other
 * waiting endings, never spending the Wake budget, and sharing 16 KB inline per prompt (#145). Plus the
 * `request-stalled` Attention check. Driven over the Daemon socket, with fake pi Drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { FakeProcess } from "./fakeDriver.ts";
import { type DelegateFixture, setupDelegate } from "./delegateFixture.ts";
import { eventually, settle, waitFor } from "./probe.ts";

/** A pi Parent with a live process and Adapter. */
const piParent = (fixture: DelegateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = yield* fixture.regent.create(name);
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
      yield* waitFor(() => process.prompts.length === 1);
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
      yield* fixture.regent.send(parent.thread.id, "Keep going.", "steer");
      yield* waitFor(() => parent.process.steers.length === 1);

      yield* piTurn(a!.process, "Result A.");
      yield* piTurn(b!.process, "Result B.");
      yield* eventually(endingsIn(fixture, parent.thread.id), (endings) => endings.length === 2);
      yield* parent.process.releaseSteer;

      yield* waitFor(() => parent.process.steers.length === 2);
      yield* parent.process.releaseSteer;
      const steered = parent.process.steers[1]!.text;
      expect(steered).toContain("2 Messages arrived");
      expect(steered).toContain(`replied to your Request ${a!.requestId} ("Task A.")`);
      expect(steered).toContain("Result A.");
      expect(steered).toContain(`replied to your Request ${b!.requestId} ("Task B.")`);
      expect(steered).toContain("Result B.");
      const endings = yield* eventually(endingsIn(fixture, parent.thread.id), (endings) =>
        endings.every((ending) => ending.status === "delivered"),
      );
      expect(endings.map((ending) => ending.outcome)).toEqual(["steered", "steered"]);
      // No new prompt: the Replies went into the running turn.
      expect(parent.process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("Replies to a Parent with no turn running yet wait, and go out together", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      const [a, b] = yield* delegateMany(fixture, parent, ["Task A.", "Task B."]);
      yield* parent.process.endTurn("completed", "Delegated.");
      yield* parent.process.handled;
      // Ben's Message is on its way to the Parent, but its turn has not started: nothing to
      // steer into, so the Replies wait for the next prompt.
      yield* fixture.regent.send(parent.thread.id, "Also check the tests.");
      yield* waitFor(() => parent.process.prompts.length === 2);

      yield* piTurn(a!.process, "Result A.");
      yield* piTurn(b!.process, "Result B.");
      yield* eventually(endingsIn(fixture, parent.thread.id), (endings) => endings.length === 2);
      expect(parent.process.prompts).toHaveLength(2);

      // Both wait in the Inbox now, so they go out together: steered into the turn that
      // starts, if their delivery runs after it starts, or in the prompt after it ends.
      yield* piTurn(parent.process, "Checked.");
      yield* waitFor(
        () => parent.process.prompts.length === 3 || parent.process.steers.length === 1,
      );
      const delivered = [
        ...parent.process.prompts.slice(2),
        ...parent.process.steers.map((s) => s.text),
      ];
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain("2 Messages arrived");
      expect(delivered[0]).toContain("Result A.");
      expect(delivered[0]).toContain("Result B.");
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
      yield* waitFor(() => parent.process.prompts.length === 2);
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
      const other = yield* fixture.regent.create("other");
      const otherProcess = yield* fixture.wake(fixture.pi, other.id);
      const otherLink = yield* fixture.linkOf(otherProcess);
      yield* otherLink.send({ to: "lead", body: "First." });
      yield* waitFor(() => parent.process.prompts.length === 2);
      yield* piTurn(parent.process, "Read it.");
      yield* otherLink.send({ to: "lead", body: "Second." });
      yield* eventually(fixture.regent.show(parent.thread.id), (detail) => detail.heldCount === 1);

      yield* piTurn(a!.process, "Result A.");
      yield* waitFor(() => parent.process.prompts.length === 3);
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
      yield* waitFor(() => parent.process.prompts.length === 2);
      const prompt = parent.process.prompts[1]!;
      expect(prompt).toContain("y".repeat(16_000));
      expect(prompt).not.toContain("y".repeat(16_001));
      expect(prompt).toContain(`regent_request with request_id ${a!.requestId}`);
      const full = yield* parent.link.request({ request_id: a!.requestId });
      expect(full.text).toContain(long);
    }).pipe(Effect.scoped),
  );

  it.effect("a very long Reply delivered with a short one leaves the short one whole", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      const [a, b] = yield* delegateMany(fixture, parent, ["Task A.", "Task B."]);
      yield* parent.process.endTurn("completed", "Delegated.");
      yield* parent.process.handled;
      // Ben's Message is on its way, so both Replies wait and go out together after it.
      yield* fixture.regent.send(parent.thread.id, "Also check the tests.");
      yield* waitFor(() => parent.process.prompts.length === 2);
      const long = "y".repeat(20_000);
      yield* piTurn(a!.process, long);
      yield* piTurn(b!.process, "Result B.");
      yield* eventually(endingsIn(fixture, parent.thread.id), (endings) => endings.length === 2);

      yield* piTurn(parent.process, "Checked.");
      yield* waitFor(
        () => parent.process.prompts.length === 3 || parent.process.steers.length === 1,
      );
      const delivered = [
        ...parent.process.prompts.slice(2),
        ...parent.process.steers.map((s) => s.text),
      ];
      expect(delivered).toHaveLength(1);
      const prompt = delivered[0]!;
      expect(prompt).toContain("2 Messages arrived");
      // The 9-byte Reply leaves 15,991 bytes of the 16 KB for the long one, which arrived first.
      expect(prompt).toContain(`replied to your Request ${b!.requestId} ("Task B.")`);
      expect(prompt).toContain("Result B.");
      expect(prompt).not.toContain(`regent_request with request_id ${b!.requestId}`);
      expect(prompt).toContain(`${"y".repeat(15_991)}\n\n[regent: Truncated`);
      expect(prompt).not.toContain("y".repeat(15_992));
      expect(prompt).toContain("shared by its 2 outcomes");
      expect(prompt).toContain(`regent_request with request_id ${a!.requestId}`);
    }).pipe(Effect.scoped),
  );
});

/** Moves the fake clock a minute at a time until `read` passes `check`. */
const afterMinutes = <A, E>(read: Effect.Effect<A, E>, check: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let minute = 0; minute < 200; minute++) {
      const value = yield* read;
      if (check(value)) return value;
      yield* TestClock.adjust("1 minute");
      yield* settle;
    }
    return yield* Effect.die(new Error("afterMinutes: the check never passed"));
  });

const stalledItems = (fixture: DelegateFixture) =>
  fixture.regent
    .attention()
    .pipe(Effect.map((items) => items.filter((item) => item.kind === "request-stalled")));

describe("request-stalled", () => {
  it.effect(
    "opens for an idle responder past the threshold, and resolves when it starts a turn",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
        const stalled = yield* fixture.regent.delegate({ task: "Stall here." });
        const stalledProcess = yield* fixture.processOf(fixture.pi, stalled.thread.id);
        yield* waitFor(() => stalledProcess.prompts.length === 1);
        // Cut off: no Reply, and the responder is idle with nothing holding it.
        yield* piTurn(stalledProcess, "Half.", "interrupted");
        const busy = yield* fixture.regent.delegate({ task: "Keep working." });
        const busyProcess = yield* fixture.processOf(fixture.pi, busy.thread.id);
        yield* waitFor(() => busyProcess.prompts.length === 1);
        yield* busyProcess.startTurn;
        yield* busyProcess.handled;

        const items = yield* afterMinutes(stalledItems(fixture), (items) => items.length > 0);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          threadId: stalled.thread.id,
          resolvedAt: null,
          summary: expect.stringContaining(stalled.requestId),
        });
        expect(items[0]!.summary).toContain("Stall here.");

        // The fake clock ran past the idle timeout, so Ben's Message may start a new process.
        yield* fixture.regent.send(stalled.thread.id, "Go on.");
        yield* waitFor(() => fixture.pi.prompts.includes("Go on."));
        const resumed = yield* fixture.processOf(fixture.pi, stalled.thread.id);
        yield* resumed.startTurn;
        yield* resumed.handled;
        const resolved = yield* eventually(stalledItems(fixture), (items) =>
          items.every((item) => item.resolvedAt !== null),
        );
        expect(resolved[0]!.resolution).toContain("started a turn");
      }).pipe(Effect.scoped),
  );

  it.effect("does not open before the Request is request_attention_after_seconds old", () =>
    Effect.gen(function* () {
      // The default threshold, 30 minutes.
      const fixture = yield* setupDelegate();
      const older = yield* fixture.regent.delegate({ task: "Older." });
      const olderProcess = yield* fixture.processOf(fixture.pi, older.thread.id);
      yield* waitFor(() => olderProcess.prompts.length === 1);
      yield* piTurn(olderProcess, "Half.", "interrupted");
      yield* TestClock.adjust("25 minutes");
      const newer = yield* fixture.regent.delegate({ task: "Newer." });
      const newerProcess = yield* fixture.processOf(fixture.pi, newer.thread.id);
      yield* waitFor(() => newerProcess.prompts.length === 1);
      yield* piTurn(newerProcess, "Half.", "interrupted");

      // The check that finds the older Request stalled sees the newer one about 5 minutes old.
      const items = yield* afterMinutes(stalledItems(fixture), (items) => items.length > 0);
      expect(items.map((item) => item.threadId)).toEqual([older.thread.id]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not open while the responder waits on its own Delegate", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
      const holding = yield* fixture.regent.delegate({ task: "Delegate onward.", name: "mid" });
      const midProcess = yield* fixture.processOf(fixture.pi, holding.thread.id);
      yield* waitFor(() => midProcess.prompts.length === 1);
      const midLink = yield* fixture.linkOf(midProcess);
      yield* midProcess.startTurn;
      yield* midLink.delegate({ task: "Leaf work.", name: "leaf" });
      yield* midProcess.endTurn("completed", "Asked leaf.");
      yield* midProcess.handled;
      const leaf = yield* fixture.regent.show("leaf");
      const leafProcess = yield* fixture.processOf(fixture.pi, leaf.id);
      yield* waitFor(() => leafProcess.prompts.length === 1);
      // The leaf is cut off and idle: its Request stalls. mid waits on it, so mid's does not.
      yield* piTurn(leafProcess, "Half.", "interrupted");

      const items = yield* afterMinutes(stalledItems(fixture), (items) => items.length > 0);
      expect(items.map((item) => item.threadId)).toEqual([leaf.id]);
    }).pipe(Effect.scoped),
  );

  it.effect("resolves when the Request ends", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "request_attention_after_seconds = 600\n" });
      const stalled = yield* fixture.regent.delegate({ task: "Stall here." });
      const process = yield* fixture.processOf(fixture.pi, stalled.thread.id);
      yield* waitFor(() => process.prompts.length === 1);
      yield* piTurn(process, "Half.", "interrupted");
      yield* afterMinutes(stalledItems(fixture), (items) => items.length > 0);
      yield* fixture.regent.archive(stalled.thread.id);
      const items = yield* eventually(stalledItems(fixture), (items) =>
        items.every((item) => item.resolvedAt !== null),
      );
      expect(items[0]!.resolution).toContain("ended");
    }).pipe(Effect.scoped),
  );
});
