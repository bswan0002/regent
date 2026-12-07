/**
 * `regent_fail` (#389; ADR-0006, "Amendment: a responder can fail its Request"): a responder that
 * can't do its task ends the Request it serves as failed, with why. Driven over the daemon socket
 * as the adapters drive it, with fake pi drivers playing every Thread.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type DelegateFixture, piTurn, setupDelegate, single } from "./delegateFixture.ts";

/** Every value of field `key` in a tool reply's `key: value` lines. */
const fields = (text: string, key: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(- )?/, ""))
    .filter((line) => line.startsWith(`${key}: `))
    .map((line) => line.slice(key.length + 2));

/** A Thread with a live process and adapter, idle after its first turn. */
const agent = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const thread = (yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name }))
      .thread;
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });
type Agent = Effect.Success<ReturnType<typeof agent>>;

/** A child that `parent` delegated to, with its Request delivered, and its adapter. */
const childOf = (fixture: DelegateFixture, parent: Agent, name: string, task: string) =>
  Effect.gen(function* () {
    const reply = yield* parent.link.delegate({ task, name });
    expect(reply.isError, reply.text).toBe(false);
    const thread = yield* fixture.regent.show(name);
    const process = yield* fixture.world.processOf(fixture.world.pi, thread.id);
    yield* fixture.world.drain();
    expect(process.prompts).toHaveLength(1);
    const link = yield* fixture.world.linkOf(process);
    return { thread, process, link, requestId: fields(reply.text, "request_id")[0]! };
  });

describe("regent_fail", () => {
  it.effect(
    "ends the served Request as failed by its responder, and the turn's final message is not its Reply",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: '[hooks]\npost-request-end = ["ended"]' });
        const lead = yield* agent(fixture, "lead");
        const worker = yield* childOf(fixture, lead, "worker", "Migrate the database.");
        yield* worker.process.startTurn;

        const failed = yield* worker.link.fail({ reason: "The schema file is missing." });
        expect(failed).toEqual({
          text: `Request ${worker.requestId} failed. Your final message will not be sent.`,
          isError: false,
        });
        const request = yield* fixture.regent.request(worker.requestId);
        expect(request).toMatchObject({
          state: "failed",
          outcome: "The schema file is missing.",
          endedBy: "alpha:worker",
        });

        // The turn's end finds no served Request: its final message is no Reply.
        yield* worker.process.endTurn("completed", "Sorry, I could not do it.");
        yield* worker.process.handled;
        yield* fixture.world.drain();
        expect(yield* fixture.regent.request(worker.requestId)).toEqual(request);
        expect(lead.process.prompts).toHaveLength(2);
        const prompt = lead.process.prompts[1]!;
        expect(prompt).toBe(
          `[regent: Thread "worker" could not do your Request ${worker.requestId} ("Migrate the database.") and failed it. Why follows.]\n\nThe schema file is missing.`,
        );

        const ended = fixture.world.hooks.runs.filter(
          (run) => run.payload.event === "post-request-end",
        );
        expect(ended).toHaveLength(1);
        expect(ended[0]!.payload).toMatchObject({
          thread: { id: worker.thread.id },
          request: {
            id: worker.requestId,
            state: "failed",
            outcome: "The schema file is missing.",
            endedBy: "alpha:worker",
          },
        });
      }).pipe(Effect.scoped),
  );

  it.effect("tells the human, as requester, that the Thread could not finish", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const delegated = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Rotate the keys.",
        })).delegated,
      );
      const process = yield* fixture.world.processOf(fixture.world.pi, delegated.thread.id);
      yield* fixture.world.drain();
      expect(process.prompts).toHaveLength(1);
      const link = yield* fixture.world.linkOf(process);
      yield* process.startTurn;
      const failed = yield* link.fail({ reason: "No access to the vault." });
      expect(failed.isError).toBe(false);
      yield* process.endTurn("completed", "Gave up.");
      yield* process.handled;
      yield* fixture.world.drain();

      const inbox = yield* fixture.regent.inbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.body).toBe(
        `Request ${delegated.requestId} ("Rotate the keys.") failed: No access to the vault.`,
      );
      const told = (yield* fixture.world.regent.attention(true)).filter(
        (item) => item.kind === "message-to-human",
      );
      expect(told).toHaveLength(1);
      expect(told[0]!.summary).toContain(`could not finish your Request ${delegated.requestId}`);
    }).pipe(Effect.scoped),
  );

  it.effect("counts as one ending of an all batch: the requester wakes once, after both", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const reply = yield* lead.link.delegate({
        targets: [
          { task: "Task a.", name: "a" },
          { task: "Task b.", name: "b" },
        ],
        wake: "all",
      });
      expect(reply.isError, reply.text).toBe(false);
      const [aId, bId] = fields(reply.text, "request_id");
      const processes = yield* Effect.forEach(["a", "b"], (name) =>
        fixture.regent
          .show(name)
          .pipe(Effect.flatMap((thread) => fixture.world.processOf(fixture.world.pi, thread.id))),
      );
      yield* fixture.world.drain();
      const [a, b] = processes as [(typeof processes)[number], (typeof processes)[number]];
      const before = lead.process.prompts.length;

      yield* a.startTurn;
      expect((yield* (yield* fixture.world.linkOf(a)).fail({ reason: "Can't." })).isError).toBe(
        false,
      );
      yield* a.endTurn("completed", "Nope.");
      yield* a.handled;
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before);

      yield* piTurn(b, "Result B.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      const prompt = lead.process.prompts[before]!;
      expect(prompt).toContain(`could not do your Request ${aId} ("Task a.") and failed it`);
      expect(prompt).toContain("Can't.");
      expect(prompt).not.toContain("Nope.");
      expect(prompt).toContain(`replied to your Request ${bId}`);
      expect(prompt).toContain("Result B.");
    }).pipe(Effect.scoped),
  );

  it.effect("is refused while the Thread's own delegate or question is open", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const mid = yield* childOf(fixture, lead, "mid", "Plan the release.");
      yield* mid.process.startTurn;
      const leaf = yield* childOf(fixture, mid, "leaf", "Write the changelog.");

      const refused = yield* mid.link.fail({ reason: "Stuck." });
      expect(refused).toEqual({
        text: `You have open Requests (${leaf.requestId}). Cancel them with regent_cancel, or wait for them, first.`,
        isError: true,
      });
      yield* mid.link.cancel({ request_id: leaf.requestId });

      const asked = yield* mid.link.ask({ question: "Which version?" });
      const questionId = fields(asked.text, "question_id")[0]!;
      const again = yield* mid.link.fail({ reason: "Stuck." });
      expect(again).toEqual({
        text: `You have open Requests (${questionId}). Cancel them with regent_cancel, or wait for them, first.`,
        isError: true,
      });
      expect((yield* fixture.regent.request(mid.requestId)).state).toBe("open");
    }).pipe(Effect.scoped),
  );

  it.effect("is refused when the Thread serves no Request, or the Request already ended", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      expect(yield* lead.link.fail({ reason: "Nothing to do." })).toEqual({
        text: "You aren't serving a Request.",
        isError: true,
      });
      expect(yield* lead.link.fail({})).toEqual({
        text: "regent_fail needs a `reason`: why you can't.",
        isError: true,
      });

      const worker = yield* childOf(fixture, lead, "worker", "Count the files.");
      yield* worker.process.startTurn;
      yield* lead.link.cancel({ request_id: worker.requestId });
      expect(yield* worker.link.fail({ reason: "Too late." })).toEqual({
        text: "You aren't serving a Request.",
        isError: true,
      });
      expect(yield* fixture.regent.request(worker.requestId)).toMatchObject({
        state: "cancelled",
      });
    }).pipe(Effect.scoped),
  );
});
