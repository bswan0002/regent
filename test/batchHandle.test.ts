/**
 * A batch id on `regent_request`, `regent_cancel`, and `regent requests` (#148), driven over the
 * daemon socket as the adapters drive it, and through the CLI in-process, with fake pi drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { makeCli } from "./cliInProcess.ts";
import { type DelegateFixture, piTurn, setupDelegate } from "./delegateFixture.ts";

/** A pi agent with a live process and adapter, idle after its first turn. */
const agent = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const thread = (yield* fixture.world.verbs.human.create({
      where: { project: "alpha" },
      name: name,
    })).thread;
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** Field `key` of a tool reply's `key: value` lines, the first one or every one. */
const field = (text: string, key: string) => fields(text, key)[0];
const fields = (text: string, key: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(- )?/, ""))
    .filter((line) => line.startsWith(`${key}: `))
    .map((line) => line.slice(key.length + 2));

/** `lead` delegates three targets as one batch; each child is mid-turn on its Request. */
const batchOfThree = (fixture: DelegateFixture) =>
  Effect.gen(function* () {
    const lead = yield* agent(fixture, "lead");
    const reply = yield* lead.link.delegate({
      targets: [
        { task: "Task A.", name: "a" },
        { task: "Task B.", name: "b" },
        { task: "Task C.", name: "c" },
      ],
      wake: "each",
    });
    expect(reply.isError, reply.text).toBe(false);
    const batchId = field(reply.text, "batch_id")!;
    const [a, b, c] = fields(reply.text, "request_id");
    const children = yield* Effect.forEach(["a", "b", "c"], (name) =>
      Effect.gen(function* () {
        const thread = yield* fixture.regent.show(name);
        const process = yield* fixture.world.processOf(fixture.world.pi, thread.id);
        yield* fixture.world.drain();
        expect(process.prompts).toHaveLength(1);
        yield* process.startTurn;
        yield* process.handled;
        return process;
      }),
    );
    return { lead, batchId, requestIds: [a!, b!, c!], children };
  });

describe("regent_request with a batch id", () => {
  it.effect("shows its requester the wake policy, whether it is complete, and every Request", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, batchId, requestIds, children } = yield* batchOfThree(fixture);
      const [a] = children;
      yield* TestClock.adjust("39 seconds");
      yield* a!.endTurn("completed", "Result A.");
      yield* a!.handled;
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      yield* piTurn(lead.process, "Noted A.");
      yield* TestClock.adjust("20 seconds");

      const shown = yield* lead.link.request({ request_id: batchId });
      expect(shown.isError, shown.text).toBe(false);
      const lines = shown.text.split("\n");
      expect(lines[0]).toBe(
        `Batch ${batchId} from you, wake each: 2 of its 3 Requests are still open. Each Reply wakes you; do not poll.`,
      );
      expect(shown.text).toContain(
        `Request ${requestIds[0]} (delegate) from alpha:lead to alpha:a: replied, ended after 39s.`,
      );
      expect(shown.text).toContain("Reply:\nResult A.");
      expect(shown.text).toContain(
        `Request ${requestIds[1]} (delegate) from alpha:lead to alpha:b: open, opened 59s ago.`,
      );
      expect(shown.text).toContain(
        `Request ${requestIds[2]} (delegate) from alpha:lead to alpha:c: open, opened 59s ago.`,
      );

      // The human sees the same batch as data.
      const view = yield* fixture.regent.batch(batchId);
      expect(view).toMatchObject({
        batchId,
        requester: "alpha:lead",
        requesterId: lead.thread.id,
        wake: "each",
        complete: false,
      });
      expect(view.requests.map((request) => request.state)).toEqual(["replied", "open", "open"]);
      expect(view.requests.map((request) => request.batchId)).toEqual([batchId, batchId, batchId]);

      // `regent requests` says how long an ended Request ran, and an open one's age.
      const { run } = makeCli(fixture.world);
      const table = yield* run(["requests", batchId], { cwd: fixture.alpha });
      const rows = table.stdout.trimEnd().split("\n").slice(2);
      expect(rows.map((row) => row.split(/\s{2,}/)[4])).toEqual(["ran 39s", "59s", "59s"]);
    }).pipe(Effect.scoped),
  );

  it.effect("is complete once no Request in it is open", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, batchId, children } = yield* batchOfThree(fixture);
      for (const [index, child] of children.entries()) {
        yield* child.endTurn("completed", `Result ${index}.`);
        yield* child.handled;
      }
      yield* fixture.world.drain();
      expect((yield* fixture.regent.batch(batchId)).complete).toBe(true);
      const shown = yield* lead.link.request({ request_id: batchId });
      expect(shown.text.split("\n")[0]).toBe(
        `Batch ${batchId} from you, wake each: complete, every Request in it has ended.`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("is refused for an agent that did not send the batch", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { batchId } = yield* batchOfThree(fixture);
      const other = yield* agent(fixture, "other");
      expect(yield* other.link.request({ request_id: batchId })).toEqual({
        isError: true,
        text: `No batch ${batchId} that you sent.`,
      });
      // Not even a child serving one of its Requests.
      const child = yield* fixture.regent.show("a");
      const process = yield* fixture.world.processOf(fixture.world.pi, child.id);
      const childLink = yield* fixture.world.linkOf(process);
      expect((yield* childLink.request({ request_id: batchId })).isError).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("lists each open Request with its batch, and a single delegate's with none", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, batchId, requestIds } = yield* batchOfThree(fixture);
      const single = yield* lead.link.delegate({ task: "Task D.", name: "d" });
      const singleId = field(single.text, "request_id")!;

      const listed = yield* lead.link.request({});
      expect(listed.text.split("\n")).toEqual([
        "Your open outgoing Requests (each Reply wakes you; do not poll):",
        expect.stringMatching(
          new RegExp(`^- ${requestIds[0]} to alpha:a, in batch ${batchId}, open \\d+s: Task A\\.$`),
        ),
        expect.stringMatching(new RegExp(`^- ${requestIds[1]} to alpha:b, in batch ${batchId},`)),
        expect.stringMatching(new RegExp(`^- ${requestIds[2]} to alpha:c, in batch ${batchId},`)),
        expect.stringMatching(new RegExp(`^- ${singleId} to alpha:d, open \\d+s: Task D\\.$`)),
      ]);
      const open = yield* fixture.regent.requests();
      expect(open.map((request) => request.batchId)).toEqual([batchId, batchId, batchId, null]);
      // One Request of a batch, looked up by its own id, carries its batch id.
      expect(yield* fixture.regent.request(requestIds[1]!)).toMatchObject({
        id: requestIds[1],
        batchId,
      });
    }).pipe(Effect.scoped),
  );
});

describe("regent_cancel with a batch id", () => {
  it.effect(
    "cancels only the open Requests, stops their children, reports earlier endings, and does not wake the canceller",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { lead, batchId, requestIds, children } = yield* batchOfThree(fixture);
        const [a, b, c] = children;
        yield* a!.endTurn("completed", "Result A.");
        yield* a!.handled;
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(2);
        yield* piTurn(lead.process, "Noted A.");

        const cancelled = yield* lead.link.cancel({ request_id: batchId, reason: "Enough" });
        expect(cancelled.isError, cancelled.text).toBe(false);
        expect(cancelled.text).toBe(
          [
            `batch_id: ${batchId}`,
            `- ${requestIds[0]}: already replied`,
            `- ${requestIds[1]}: cancelled`,
            `- ${requestIds[2]}: cancelled`,
            "stopped: alpha:b, alpha:c (each stays live and idle)",
            `Reply to ${requestIds[0]}:`,
            "Result A.",
          ].join("\n"),
        );
        yield* fixture.world.drain();
        expect([b!.interrupts, c!.interrupts]).toEqual([1, 1]);
        yield* b!.endTurn("interrupted", "Half of B.");
        yield* b!.handled;
        yield* c!.endTurn("interrupted", "Half of C.");
        yield* c!.handled;
        yield* fixture.world.drain();
        expect(a!.interrupts).toBe(0);
        for (const requestId of requestIds.slice(1)) {
          expect(yield* fixture.regent.request(requestId)).toMatchObject({
            state: "cancelled",
            endedBy: "alpha:lead",
            outcome: expect.stringContaining("Enough."),
          });
        }
        // The canceller is never woken by its own cancel.
        expect(lead.process.prompts).toHaveLength(2);
        expect(yield* fixture.regent.batch(batchId)).toMatchObject({ complete: true });

        // Cancelling again stops nothing and says how each had ended.
        const again = yield* lead.link.cancel({ request_id: batchId });
        expect(again.text.split("\n").slice(0, 4)).toEqual([
          `batch_id: ${batchId}`,
          `- ${requestIds[0]}: already replied`,
          `- ${requestIds[1]}: already cancelled`,
          `- ${requestIds[2]}: already cancelled`,
        ]);
        expect(again.text).not.toContain("stopped:");
      }).pipe(Effect.scoped),
  );

  it.effect("one Request id from a batch cancels just that Request", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, batchId, requestIds, children } = yield* batchOfThree(fixture);
      const [a, b, c] = children;
      const cancelled = yield* lead.link.cancel({ request_id: requestIds[1] });
      expect(field(cancelled.text, "status")).toBe("cancelled");
      yield* fixture.world.drain();
      expect(b!.interrupts).toBe(1);
      expect(a!.interrupts + c!.interrupts).toBe(0);
      expect((yield* fixture.regent.requests()).map((request) => request.id)).toEqual([
        requestIds[0],
        requestIds[2],
      ]);
      expect(yield* fixture.regent.batch(batchId)).toMatchObject({ complete: false });
      // The rest still reply.
      yield* a!.endTurn("completed", "Result A.");
      yield* a!.handled;
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      expect(lead.process.prompts[1]).toContain("Result A.");
    }).pipe(Effect.scoped),
  );

  it.effect("only the batch's requester may cancel it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { batchId, children } = yield* batchOfThree(fixture);
      const other = yield* agent(fixture, "other");
      expect(yield* other.link.cancel({ request_id: batchId })).toEqual({
        isError: true,
        text: `No batch ${batchId} that you sent. Only a batch's requester may cancel it; regent_request lists yours.`,
      });
      yield* fixture.world.drain();
      expect(children.map((child) => child.interrupts)).toEqual([0, 0, 0]);
      expect(yield* fixture.regent.requests()).toHaveLength(3);
    }).pipe(Effect.scoped),
  );
});

describe("regent requests", () => {
  it.effect("shows each Request's batch, and one batch by its id, with --json", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { batchId, requestIds } = yield* batchOfThree(fixture);
      const { run } = makeCli(fixture.world);
      const cli = (...args: ReadonlyArray<string>) => run(args, { cwd: fixture.alpha });

      const table = yield* cli("requests");
      expect(table.stderr).toBe("");
      const [header, ...rows] = table.stdout.trimEnd().split("\n");
      expect(header!.split(/\s+/)).toEqual(["ID", "BATCH", "FROM", "TO", "STATE", "AGE", "TASK"]);
      expect(rows.map((row) => row.split(/\s+/).slice(0, 2))).toEqual(
        requestIds.map((id) => [id, batchId]),
      );
      const json = JSON.parse((yield* cli("requests", "--json")).stdout) as {
        requests: Array<{ id: string; batchId: string | null }>;
      };
      expect(json.requests.map((request) => request.batchId)).toEqual([batchId, batchId, batchId]);

      const one = yield* cli("requests", batchId);
      expect(one.stderr).toBe("");
      const [title, columns, ...members] = one.stdout.trimEnd().split("\n");
      expect(title).toBe(`Batch ${batchId} from alpha:lead, wake each: 3 of 3 Requests open.`);
      expect(columns!.split(/\s+/)).toEqual(["ID", "FROM", "TO", "STATE", "AGE", "TASK"]);
      expect(members.map((row) => row.split(/\s+/)[0])).toEqual(requestIds);
      expect(JSON.parse((yield* cli("requests", batchId, "--json")).stdout)).toMatchObject({
        batchId,
        wake: "each",
        complete: false,
        requests: requestIds.map((id) => ({ id, batchId, state: "open" })),
      });
    }).pipe(Effect.scoped),
  );
});
