/**
 * The `all` wake policy (#147): a batch's endings wait in the requester's inbox until every
 * Request in it has ended, then go out together in one prompt. Driven over the daemon socket as
 * the CLI and the adapters drive it, with fake pi drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { startedBatch, type DelegateFixture, piTurn, setupDelegate } from "./delegateFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { crashImage, tempStateDir } from "./harness.ts";

const ALL_NEXT =
  "Their Replies wake you once, when all 3 have ended. Do not poll or wait. Continue other work, and end your turn when none is left.";

/** Field `key` of a tool reply's `key: value` lines, every one. */
const fields = (text: string, key: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(- )?/, ""))
    .filter((line) => line.startsWith(`${key}: `))
    .map((line) => line.slice(key.length + 2));

/** A pi Thread with a live process and adapter, idle after its first turn. */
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
type Agent = Effect.Success<ReturnType<typeof agent>>;

/** A child's fake pi process once its Request reached it. */
const childProcess = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const child = yield* fixture.regent.show(name);
    const process = yield* fixture.world.processOf(fixture.world.pi, child.id);
    yield* fixture.world.drain();
    expect(process.prompts).toHaveLength(1);
    return process;
  });

/**
 * `parent` sends a batch of `names`, one child each, under its default policy, and each child
 * gets its Request. Returns the reply, each child's process, and each Request id.
 */
const fanOut = (
  fixture: DelegateFixture,
  parent: Agent,
  names: ReadonlyArray<string>,
  extra: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const reply = yield* parent.link.delegate({
      targets: names.map((name) => ({ task: `Task ${name}.`, name })),
      ...extra,
    });
    expect(reply.isError, reply.text).toBe(false);
    const children = yield* Effect.forEach(names, (name) => childProcess(fixture, name));
    return {
      reply,
      batchId: fields(reply.text, "batch_id")[0]!,
      children,
      requestIds: fields(reply.text, "request_id"),
    };
  });

/** Drains, then checks that `count` endings from children wait in the Thread's inbox, undelivered. */
const endingsWaiting = (
  fixture: DelegateFixture,
  threadId: string,
  count: number,
  options: { readonly held?: number } = {},
) =>
  Effect.gen(function* () {
    yield* fixture.world.drain(options);
    const detail = yield* fixture.regent.show(threadId);
    expect(
      detail.recentMessages.filter(
        (message) => message.senderThreadId !== null && message.status === "pending",
      ),
    ).toHaveLength(count);
  });

/** The prompts a process has been handed since `from`. */
const since = (process: FakeProcess, from: number) => process.prompts.slice(from);

describe("the all wake policy", () => {
  it.effect("is the default for several targets, and says so in next", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { reply } = yield* fanOut(fixture, lead, ["a", "b", "c"]);
      expect(fields(reply.text, "wake")).toEqual(["all"]);
      expect(fields(reply.text, "next")).toEqual([ALL_NEXT]);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers nothing until the last Request ends, then one prompt with every ending", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const lead = yield* agent(fixture, "lead");
      const { batchId, children, requestIds } = yield* fanOut(fixture, lead, ["a", "b", "c"]);
      const [a, b, c] = children as [FakeProcess, FakeProcess, FakeProcess];
      const before = lead.process.prompts.length;

      yield* piTurn(a, "Result A.");
      yield* piTurn(b, "Result B.", "failed");
      yield* fixture.world.regent.archive((yield* fixture.regent.show("b")).id);
      yield* endingsWaiting(fixture, lead.thread.id, 2);
      yield* fixture.world.drain();
      expect(since(lead.process, before)).toEqual([]);
      expect((yield* fixture.regent.show(lead.thread.id)).turnState).toBe("waiting");

      yield* piTurn(c, "Result C.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      const prompt = lead.process.prompts[before]!;
      expect(prompt).toContain(
        `[regent: Your batch ${batchId} is complete: all 3 of its Requests have ended. Their endings follow.]`,
      );
      expect(prompt).toContain(
        `replied to your Request ${requestIds[0]} ("Task a."). Its Reply follows.]\nResult A.`,
      );
      expect(prompt).toContain(`Your Request ${requestIds[1]} to Thread "b" ("Task b.") failed.`);
      expect(prompt).toContain("alpha/b was archived before it replied.");
      expect(prompt).toContain(`replied to your Request ${requestIds[2]}`);
      expect(prompt).toContain("Result C.");
      yield* piTurn(lead.process, "All in.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      // Endings never spend the Wake budget.
      expect((yield* fixture.regent.show(lead.thread.id)).wakeBudgetLeft).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "holds endings across a Message, a question, and another batch waking the requester",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const lead = yield* agent(fixture, "lead");
        const { batchId, children } = yield* fanOut(fixture, lead, ["a", "b"]);
        const [a, b] = children as [FakeProcess, FakeProcess];
        const bLink = yield* fixture.world.linkOf(b);
        let seen = lead.process.prompts.length;
        const next = Effect.gen(function* () {
          yield* fixture.world.drain();
          expect(lead.process.prompts).toHaveLength(seen + 1);
          seen += 1;
          return lead.process.prompts[seen - 1]!;
        });

        yield* piTurn(a, "Result A.");
        yield* endingsWaiting(fixture, lead.thread.id, 1);

        // A Message from the human.
        yield* fixture.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "Status?" });
        expect(yield* next).toBe("Status?");
        yield* piTurn(lead.process, "Working.");

        // A question from b.
        yield* b.startTurn;
        yield* b.handled;
        const asked = yield* bLink.ask({ question: "Which branch?" });
        expect(asked.isError, asked.text).toBe(false);
        yield* b.endTurn("completed", "Asked.");
        yield* b.handled;
        const question = yield* next;
        expect(question).toContain("asks you a question");
        expect(question).not.toContain("Result A.");
        yield* lead.process.startTurn;
        yield* lead.process.handled;
        const questionId = /\((question-[^)]+)\)/.exec(question)![1]!;
        yield* lead.link.answer({ question_id: questionId, answer: "main" });

        // Another batch, under each, whose Reply wakes the lead.
        const other = yield* fanOut(fixture, lead, ["x", "y"], { wake: "each" });
        yield* lead.process.endTurn("completed", "Answered and delegated.");
        yield* lead.process.handled;
        yield* piTurn(other.children[0]!, "Result X.");
        const fromX = yield* next;
        expect(fromX).toContain("Result X.");
        expect(fromX).not.toContain("Result A.");
        expect(fromX).not.toContain(batchId);
        yield* piTurn(lead.process, "Noted X.");

        // b gets its answer, then replies: the batch completes.
        yield* fixture.world.drain();
        expect(b.prompts).toHaveLength(2);
        yield* piTurn(b, "Result B.");
        const whole = yield* next;
        expect(whole).toContain(`Your batch ${batchId} is complete`);
        expect(whole).toContain("Result A.");
        expect(whole).toContain("Result B.");
      }).pipe(Effect.scoped),
  );

  it.effect("steers the whole batch into a running turn", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { batchId, children } = yield* fanOut(fixture, lead, ["a", "b"]);
      yield* piTurn(children[0]!, "Result A.");
      yield* endingsWaiting(fixture, lead.thread.id, 1);
      yield* fixture.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "Keep going." });
      yield* fixture.world.drain();
      expect(lead.process.prompts.at(-1)).toBe("Keep going.");
      yield* lead.process.startTurn;
      yield* lead.process.handled;

      yield* piTurn(children[1]!, "Result B.");
      yield* fixture.world.drain();
      expect(lead.process.steers).toHaveLength(1);
      const steered = lead.process.steers[0]!.text;
      expect(steered).toContain(`Your batch ${batchId} is complete`);
      expect(steered).toContain("Result A.");
      expect(steered).toContain("Result B.");
    }).pipe(Effect.scoped),
  );

  it.effect("a steer from a child that replied carries its whole batch, not just its ending", () =>
    Effect.gen(function* () {
      // Each steer is read at once and then waits for `releaseSteer`, holding back the lead's
      // effects, the endings delivery among them.
      const fixture = yield* setupDelegate({ pi: { echoSteersEarly: true } });
      const lead = yield* agent(fixture, "lead");
      const { batchId, children } = yield* fanOut(fixture, lead, ["a", "b"]);
      const [a, b] = children as [FakeProcess, FakeProcess];
      const aLink = yield* fixture.world.linkOf(a);
      yield* piTurn(a, "Result A.");
      yield* endingsWaiting(fixture, lead.thread.id, 1);
      yield* fixture.world.verbs.human.send({
        to: { ref: lead.thread.id },
        body: "Wait for them.",
      });
      yield* fixture.world.drain();
      expect(lead.process.prompts.at(-1)).toBe("Wait for them.");
      yield* lead.process.startTurn;
      yield* lead.process.handled;
      yield* fixture.world.verbs.human.send({
        to: { ref: lead.thread.id },
        body: "Hold on.",
        mode: "steer",
      });
      yield* lead.process.steered(1);

      // b's Reply completes the batch while the endings delivery waits; then a steers.
      yield* piTurn(b, "Result B.");
      yield* endingsWaiting(fixture, lead.thread.id, 2, { held: 1 });
      expect(lead.process.steers).toHaveLength(1);
      const sent = yield* aLink.send({ to: "lead", body: "One more thing.", mode: "steer" });
      expect(sent.isError, sent.text).toBe(false);
      yield* lead.process.releaseSteer;
      yield* lead.process.steered(2);
      yield* lead.process.releaseSteer;
      const steered = lead.process.steers[1]!.text;
      expect(steered).toContain(`Your batch ${batchId} is complete`);
      expect(steered).toContain("Result A.");
      expect(steered).toContain("Result B.");
      expect(steered).toContain("One more thing.");
      yield* lead.process.endTurn("completed", "Got it all.");
      yield* lead.process.handled;
      yield* fixture.world.drain();
      expect(lead.process.steers).toHaveLength(2);
      expect(lead.process.prompts.at(-1)).toBe("Wait for them.");
    }).pipe(Effect.scoped),
  );

  it.effect("two endings committing together deliver the batch once", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { children } = yield* fanOut(fixture, lead, ["a", "b", "c"]);
      const before = lead.process.prompts.length;
      yield* piTurn(children[0]!, "Result A.");
      yield* Effect.all([piTurn(children[1]!, "Result B."), piTurn(children[2]!, "Result C.")], {
        concurrency: "unbounded",
      });
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      yield* piTurn(lead.process, "Done.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      for (const text of ["Result A.", "Result B.", "Result C."]) {
        expect(lead.process.prompts[before]).toContain(text);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("an inbox delivered before the last ending arrives keeps the batch whole", () =>
    Effect.gen(function* () {
      // Each steer is read at once and then waits for `releaseSteer`, holding back the effects
      // of the Thread it went to: here, b's Reply on its way to the lead.
      const fixture = yield* setupDelegate({ pi: { echoSteersEarly: true } });
      const lead = yield* agent(fixture, "lead");
      const { batchId, children } = yield* fanOut(fixture, lead, ["a", "b"]);
      const [a, b] = children as [FakeProcess, FakeProcess];
      yield* piTurn(a, "Result A.");
      yield* endingsWaiting(fixture, lead.thread.id, 1);
      yield* fixture.world.verbs.human.send({
        to: { ref: lead.thread.id },
        body: "Wait for them.",
      });
      yield* fixture.world.drain();
      expect(lead.process.prompts.at(-1)).toBe("Wait for them.");
      yield* lead.process.startTurn;
      yield* lead.process.handled;
      yield* b.startTurn;
      yield* b.handled;
      yield* fixture.world.verbs.human.send({
        to: { ref: (yield* fixture.regent.show("b")).id },
        body: "Wrap up.",
        mode: "steer",
      });
      yield* b.steered(1);

      // b's Reply commits; its ending waits behind the steer. The lead's turn ends meanwhile.
      yield* b.endTurn("completed", "Result B.");
      yield* b.handled;
      expect((yield* fixture.regent.show("b")).servedRequest).toBeNull();
      const before = lead.process.prompts.length;
      yield* lead.process.endTurn("completed", "Still waiting.");
      yield* lead.process.handled;
      yield* fixture.world.drain({ held: 1 });
      expect(lead.process.prompts).toHaveLength(before);

      yield* b.releaseSteer;
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      const prompt = lead.process.prompts[before]!;
      expect(prompt).toContain(`Your batch ${batchId} is complete`);
      expect(prompt).toContain("Result A.");
      expect(prompt).toContain("Result B.");
    }).pipe(Effect.scoped),
  );

  it.effect("a cancel racing a Reply delivers the batch once", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { children, requestIds } = yield* fanOut(fixture, lead, ["a", "b"]);
      const before = lead.process.prompts.length;
      yield* piTurn(children[0]!, "Result A.");
      yield* children[1]!.startTurn;
      yield* children[1]!.handled;
      yield* Effect.all(
        [
          children[1]!.endTurn("completed", "Result B.").pipe(Effect.andThen(children[1]!.handled)),
          lead.link.cancel({ request_id: requestIds[1]! }),
        ],
        { concurrency: "unbounded" },
      );
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      yield* piTurn(lead.process, "Done.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      expect(lead.process.prompts[before]).toContain("Result A.");
    }).pipe(Effect.scoped),
  );
});

describe("endings of an all batch from elsewhere", () => {
  it.effect("the requester's own cancel counts, and is left out of the prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { batchId, children, requestIds } = yield* fanOut(fixture, lead, ["a", "b"]);
      const before = lead.process.prompts.length;
      yield* piTurn(children[0]!, "Result A.");
      yield* endingsWaiting(fixture, lead.thread.id, 1);
      const cancelled = yield* lead.link.cancel({ request_id: requestIds[1]! });
      expect(cancelled.isError, cancelled.text).toBe(false);
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      const prompt = lead.process.prompts[before]!;
      expect(prompt).toContain(
        `[regent: Your batch ${batchId} is complete: all 2 of its Requests have ended. 1 ending follows; you already know how the other 1 ended.]`,
      );
      expect(prompt).toContain("Result A.");
      expect(prompt).not.toContain(requestIds[1]!);
    }).pipe(Effect.scoped),
  );

  it.effect("a batch ended entirely by the requester's own cancels delivers nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { requestIds } = yield* fanOut(fixture, lead, ["a", "b"]);
      const before = lead.process.prompts.length;
      for (const requestId of requestIds) yield* lead.link.cancel({ request_id: requestId });
      yield* fixture.world.drain();
      yield* fixture.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "Anything?" });
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      expect(lead.process.prompts[before]).toBe("Anything?");
    }).pipe(Effect.scoped),
  );

  it.effect("a batch cancel by its requester ends it in one command, delivering only Replies", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const whole = yield* fanOut(fixture, lead, ["a", "b"]);
      const before = lead.process.prompts.length;
      const cancelled = yield* lead.link.cancel({ request_id: whole.batchId });
      expect(cancelled.isError, cancelled.text).toBe(false);
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before);

      const part = yield* fanOut(fixture, lead, ["c", "d", "e"]);
      yield* piTurn(part.children[0]!, "Result C.");
      yield* endingsWaiting(fixture, lead.thread.id, 1);
      yield* lead.link.cancel({ request_id: part.batchId });
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      const prompt = lead.process.prompts[before]!;
      expect(prompt).toContain(
        `Your batch ${part.batchId} is complete: all 3 of its Requests have ended. 1 ending follows; you already know how the other 2 ended.`,
      );
      expect(prompt).toContain("Result C.");
      expect(prompt).not.toContain(whole.batchId);
      yield* piTurn(lead.process, "Noted.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
    }).pipe(Effect.scoped),
  );

  it.effect("the human's stop and an ancestor's stop are delivered as cancelled, naming who", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const top = yield* agent(fixture, "top");
      const reply = yield* top.link.delegate({ task: "Lead the work.", name: "lead" });
      expect(reply.isError).toBe(false);
      const leadProcess = yield* childProcess(fixture, "lead");
      const leadLink = yield* fixture.world.linkOf(leadProcess);
      const lead = {
        thread: yield* fixture.regent.show("lead"),
        process: leadProcess,
        link: leadLink,
      };
      yield* leadProcess.startTurn;
      yield* leadProcess.handled;
      const { batchId, children, requestIds } = yield* fanOut(fixture, lead, ["a", "b", "c"]);
      yield* leadProcess.endTurn("completed", "Delegated.");
      yield* leadProcess.handled;
      const before = leadProcess.prompts.length;

      yield* fixture.world.verbs.human.stop({
        thread: { ref: (yield* fixture.regent.show("a")).id },
        reason: "Not needed",
      });
      const stopped = yield* top.link.stop({ thread: "b", reason: "Too slow" });
      expect(stopped.isError, stopped.text).toBe(false);
      yield* endingsWaiting(fixture, lead.thread.id, 2);
      expect(leadProcess.prompts).toHaveLength(before);

      yield* piTurn(children[2]!, "Result C.");
      yield* fixture.world.drain();
      expect(leadProcess.prompts).toHaveLength(before + 1);
      const prompt = leadProcess.prompts[before]!;
      expect(prompt).toContain(`Your batch ${batchId} is complete`);
      expect(prompt).toContain(
        `Your Request ${requestIds[0]} to Thread "a" ("Task a.") was cancelled.`,
      );
      expect(prompt).toContain("Cancelled: the human stopped alpha/a: Not needed.");
      expect(prompt).toContain(
        `Your Request ${requestIds[1]} to Thread "b" ("Task b.") was cancelled.`,
      );
      expect(prompt).toContain("Cancelled: alpha/top stopped alpha/b: Too slow.");
      expect(prompt).toContain("Result C.");
    }).pipe(Effect.scoped),
  );

  it.effect("the crash-loop cap fails a Request, held with the rest", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { batchId, children } = yield* fanOut(fixture, lead, ["a", "worker"]);
      const before = lead.process.prompts.length;
      const worker = (yield* fixture.regent.show("worker")).id;
      yield* piTurn(children[1]!, "Found the bug in parser.ts.", "interrupted");
      yield* fixture.world.verbs.human.send({ to: { ref: worker }, body: "Keep going." });
      yield* fixture.world.drain();
      expect(children[1]!.prompts).toHaveLength(2);
      yield* children[1]!.startTurn;
      yield* children[1]!.handled;
      const processes = () => fixture.world.pi.processes.filter((p) => p.spec.threadId === worker);
      for (let i = 0; i < 3; i++) {
        const count = processes().length;
        const exiting = processes().at(-1)!;
        yield* exiting.exit(1);
        yield* exiting.released;
        yield* fixture.world.drain();
        expect(processes()).toHaveLength(count + 1);
        expect(processes().at(-1)!.prompts.length).toBeGreaterThan(0);
        yield* processes().at(-1)!.startTurn;
        yield* processes().at(-1)!.handled;
      }
      const last = processes().at(-1)!;
      yield* last.exit(1);
      yield* last.released;
      yield* endingsWaiting(fixture, lead.thread.id, 1);
      expect(lead.process.prompts).toHaveLength(before);

      yield* piTurn(children[0]!, "Result A.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before + 1);
      const prompt = lead.process.prompts[before]!;
      expect(prompt).toContain(`Your batch ${batchId} is complete`);
      expect(prompt).toContain("alpha/worker lost its process 4 times within 5 minutes");
      expect(prompt).toContain("Found the bug in parser.ts.");
      expect(prompt).toContain("Result A.");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a stop of the requester ends the batch in one command; the user's next word delivers it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const lead = yield* agent(fixture, "lead");
        const { batchId, children } = yield* fanOut(fixture, lead, ["a", "b", "c"]);
        const before = lead.process.prompts.length;
        yield* piTurn(children[0]!, "Result A.");
        yield* endingsWaiting(fixture, lead.thread.id, 1);

        yield* fixture.world.verbs.human.stop({ thread: { ref: lead.thread.id } });
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(before);

        yield* fixture.world.verbs.human.send({
          to: { ref: lead.thread.id },
          body: "Where are we?",
        });
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(before + 1);
        const prompt = lead.process.prompts[before]!;
        expect(prompt).toContain(
          `Your batch ${batchId} is complete: all 3 of its Requests have ended. 1 ending follows; you already know how the other 2 ended.`,
        );
        expect(prompt).toContain("Result A.");
        expect(prompt).toContain("Where are we?");
      }).pipe(Effect.scoped),
  );

  it.effect("an archived requester never gets the held endings", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const { requestIds } = yield* fanOut(fixture, lead, ["a", "b"]);
      const a = fixture.world.pi.processes.find(
        (p) => p.spec.threadId !== lead.thread.id && p.prompts[0]?.includes(requestIds[0]!),
      )!;
      const before = lead.process.prompts.length;
      yield* piTurn(a, "Result A.");
      yield* endingsWaiting(fixture, lead.thread.id, 1);
      yield* fixture.world.regent.archive(lead.thread.id);
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(before);
      for (const requestId of requestIds) {
        expect((yield* fixture.regent.request(requestId)).state).not.toBe("open");
      }
    }).pipe(Effect.scoped),
  );
});

describe("the human's all batch", () => {
  it.effect("gives one message-to-human item, once the batch completes, with every ending", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const result = startedBatch(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          targets: [{ task: "Task A." }, { task: "Task B." }, { task: "Task C." }],
        })).delegated,
      );
      expect(result.wake).toBe("all");
      const processes = yield* Effect.forEach(result.children, (child) =>
        childProcess(fixture, child.thread.name),
      );
      yield* piTurn(processes[0]!, "Done A.");
      yield* fixture.world.regent.archive(result.children[1]!.thread.id);
      yield* fixture.world.drain();
      const items = () =>
        fixture.world.regent
          .attention(true)
          .pipe(Effect.map((list) => list.filter((item) => item.kind === "message-to-human")));
      expect(yield* items()).toEqual([]);

      yield* piTurn(processes[2]!, "Done C.");
      yield* fixture.world.drain();
      const listed = yield* items();
      expect(listed).toHaveLength(1);
      const item = listed[0];
      expect(item!.summary).toContain(`your batch ${result.batchId}`);
      const inbox = yield* fixture.regent.inbox();
      expect(inbox).toHaveLength(1);
      const body = inbox[0]!.body;
      expect(body).toContain(
        `Batch ${result.batchId} is complete: all 3 of its Requests have ended.`,
      );
      expect(body).toContain("Done A.");
      expect(body).toContain(`Request ${result.children[1]!.requestId}`);
      expect(body).toContain("failed");
      expect(body).toContain("Done C.");
      yield* fixture.world.drain();
      expect(yield* items()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
  it.effect("leaves out the children the human stopped, and says so", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const result = startedBatch(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          targets: [{ task: "Task A." }, { task: "Task B." }],
        })).delegated,
      );
      const processes = yield* Effect.forEach(result.children, (child) =>
        childProcess(fixture, child.thread.name),
      );
      yield* fixture.world.verbs.human.stop({ thread: { ref: result.children[0]!.thread.id } });
      yield* piTurn(processes[1]!, "Done B.");
      yield* fixture.world.drain();
      const inbox = yield* fixture.regent.inbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.body).toBe(
        `Batch ${result.batchId} is complete: all 2 of its Requests have ended. 1 ending follows; you already know how the other 1 ended.\n\nReply to Request ${result.children[1]!.requestId} ("Task B."):\n\nDone B.`,
      );
    }).pipe(Effect.scoped),
  );
});

describe("an all batch across a daemon crash", () => {
  /** Boots a delegate fixture on `dirs` in `scope`, for a crash to end. */
  const crashable = Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const first = yield* setupDelegate({
      ...dirs,
    }).pipe(Scope.provide(scope));
    const crash = Effect.gen(function* () {
      const image = yield* crashImage(dirs.stateDir);
      yield* Scope.close(scope, Exit.void);
      yield* image.restore;
      return yield* setupDelegate({
        ...dirs,
      });
    });
    return { first, scope, crash };
  });

  /** Drains, then the latest process of a Thread on `fixture`'s fake pi, checked to have `count` prompts or more. */
  const latest = (fixture: DelegateFixture, threadId: string, count: number) =>
    Effect.gen(function* () {
      yield* fixture.world.drain();
      const process = fixture.world.pi.processes.findLast((p) => p.spec.threadId === threadId);
      expect(process?.prompts.length ?? 0).toBeGreaterThanOrEqual(count);
      return process!;
    });

  it.effect("keeps held endings held across a restart, and delivers them once on completion", () =>
    Effect.gen(function* () {
      const { first, scope, crash } = yield* crashable;
      const lead = yield* agent(first, "lead").pipe(Scope.provide(scope));
      const { batchId, children } = yield* fanOut(first, lead, ["a", "b"]).pipe(
        Scope.provide(scope),
      );
      yield* piTurn(children[0]!, "Result A.");
      yield* endingsWaiting(first, lead.thread.id, 1);
      const next = yield* crash;

      // b's Request was being served when the daemon died: b is woken again to finish it.
      const b = yield* latest(next, (yield* next.regent.show("b")).id, 1);
      yield* next.world.drain();
      const leadPrompts = () =>
        next.world.pi.processes
          .filter((p) => p.spec.threadId === lead.thread.id)
          .flatMap((p) => p.prompts);
      expect(leadPrompts()).toEqual([]);
      yield* piTurn(b, "Result B.");
      const parent = yield* latest(next, lead.thread.id, 1);
      expect(parent.prompts[0]).toContain(`Your batch ${batchId} is complete`);
      expect(parent.prompts[0]).toContain("Result A.");
      expect(parent.prompts[0]).toContain("Result B.");
      yield* piTurn(parent, "Both in.");
      yield* next.world.drain();
      expect(parent.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a restart between the last ending and its delivery delivers the batch once", () =>
    Effect.gen(function* () {
      const { first, scope, crash } = yield* crashable;
      const lead = yield* agent(first, "lead").pipe(Scope.provide(scope));
      const { batchId, children } = yield* fanOut(first, lead, ["a", "b"]).pipe(
        Scope.provide(scope),
      );
      yield* piTurn(children[0]!, "Result A.");
      yield* endingsWaiting(first, lead.thread.id, 1);
      // A prompt on its way, whose turn has not started, keeps the completed batch waiting.
      yield* first.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "Keep going." });
      yield* first.world.drain();
      expect(lead.process.prompts.at(-1)).toBe("Keep going.");
      const before = lead.process.prompts.length;
      yield* piTurn(children[1]!, "Result B.");
      yield* endingsWaiting(first, lead.thread.id, 2);
      expect(lead.process.prompts).toHaveLength(before);
      const next = yield* crash;

      const parent = yield* latest(next, lead.thread.id, 1);
      const prompt = parent.prompts[0]!;
      expect(prompt).toContain("Keep going.");
      expect(prompt).toContain(`Your batch ${batchId} is complete`);
      expect(prompt).toContain("Result A.");
      expect(prompt).toContain("Result B.");
      yield* piTurn(parent, "Both in.");
      yield* next.world.drain();
      expect(
        next.world.pi.processes
          .filter((p) => p.spec.threadId === lead.thread.id)
          .flatMap((p) => p.prompts),
      ).toEqual([prompt]);
    }).pipe(Effect.scoped),
  );
});
