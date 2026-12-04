/**
 * Questions (#51): a Child asks its Parent with `regent_ask`, the Parent answers with
 * `regent_answer` or the user with `regent answer`, and the user hears of a Question nobody answers.
 * Driven over the Daemon socket as the CLI and Adapters drive it, with fake pi Drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Verbs from "../src/client/Verbs.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { type DelegateFixture, setupDelegate } from "./delegateFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { crashImage, rejected, tempStateDir } from "./harness.ts";

/** Field `key` of a tool reply's `key: value` lines. */
const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

/** Plays one pi turn on a prompt it was handed: start, then end with `text`. */
const piTurn = (process: FakeProcess, text: string) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn("completed", text);
    yield* process.handled;
  });

/** A pi Parent, idle, with a pi Child that has received its Request and has an Adapter. */
const family = (fixture: DelegateFixture) =>
  Effect.gen(function* () {
    const lead = (yield* fixture.verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
      .thread;
    const leadProcess = yield* fixture.wake(fixture.pi, lead.id);
    const leadLink = yield* fixture.linkOf(leadProcess);
    const delegated = yield* leadLink.delegate({ task: "Fix the login bug.", name: "worker" });
    const requestId = field(delegated.text, "request_id")!;
    yield* piTurn(leadProcess, "Delegated.");
    const worker = yield* fixture.regent.show("worker");
    const workerProcess = yield* fixture.processOf(fixture.pi, worker.id);
    expect(workerProcess.prompts).toHaveLength(1);
    const workerLink = yield* fixture.linkOf(workerProcess);
    return { lead, leadProcess, leadLink, requestId, worker, workerProcess, workerLink };
  });

/** The Child asks within its turn, then ends the turn; returns the Question's id. */
const askAndEnd = (
  fixture: DelegateFixture,
  process: FakeProcess,
  link: { readonly ask: (args: Record<string, unknown>) => Effect.Effect<{ text: string }> },
  question: string,
  finalText = "I asked.",
) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    const asked = yield* link.ask({ question });
    yield* process.endTurn("completed", finalText);
    yield* process.handled;
    yield* fixture.drain();
    return { id: field(asked.text, "question_id")!, text: asked.text };
  });

const unanswered = (fixture: DelegateFixture) =>
  fixture.regent
    .attention()
    .pipe(Effect.map((items) => items.filter((item) => item.kind === "question-unanswered")));

describe("Questions", () => {
  it.effect(
    "a Child's Question Wakes its Parent, and the Parent's answer resumes the Child, whose Reply then follows",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const f = yield* family(fixture);
        expect(f.workerProcess.spec.hasParent).toBe(true);
        expect(f.leadProcess.spec.hasParent).toBeFalsy();

        const asked = yield* askAndEnd(
          fixture,
          f.workerProcess,
          f.workerLink,
          "Which login flow: OAuth or password?\nBoth are in src/auth.",
        );
        expect(field(asked.text, "status")).toBe("asked");
        expect(field(asked.text, "to")).toBe("alpha/lead");
        expect(field(asked.text, "next")).toBe(
          "The answer will Wake you. Do not poll or wait. Continue what you can without it, and end your turn when nothing is left.",
        );
        // The open Question holds the Child's Reply.
        expect((yield* fixture.regent.request(f.requestId)).state).toBe("open");

        expect(f.leadProcess.prompts).toHaveLength(2);
        expect(f.leadProcess.prompts[1]).toBe(
          `[regent: Thread "worker" asks you a Question (${asked.id}) while serving Request ${f.requestId} ("Fix the login bug."). If the answer follows from your task, answer it with regent_answer, question_id "${asked.id}". Otherwise ask the human with regent_send to "human", then pass the answer on with regent_answer. Do not invent an answer. Your final message does not answer it.]\n\nWhich login flow: OAuth or password?\nBoth are in src/auth.`,
        );
        // A Question spends its Parent's Wake budget.
        const lead = yield* fixture.regent.show(f.lead.id);
        expect(lead.wakeBudgetLeft).toBe(lead.wakeBudget - 1);

        // The Parent's final message does not answer it; regent_answer does.
        yield* f.leadProcess.startTurn;
        const answered = yield* f.leadLink.answer({ question_id: asked.id, answer: "OAuth." });
        expect(answered).toEqual({
          isError: false,
          text: `Answered ${asked.id}: alpha/worker gets your answer and Wakes for it.`,
        });
        yield* f.leadProcess.endTurn("completed", "Answered worker.");
        yield* f.leadProcess.handled;
        yield* fixture.drain();

        expect(f.workerProcess.prompts).toHaveLength(2);
        expect(f.workerProcess.prompts[1]).toBe(
          `[regent: Thread "lead" answered your Question ${asked.id} ("Which login flow: OAuth or password?"). The answer follows.]\n\nOAuth.`,
        );
        // The answer Wakes the Child for free.
        const worker = yield* fixture.regent.show(f.worker.id);
        expect(worker.wakeBudgetLeft).toBe(worker.wakeBudget - 1);
        expect(yield* fixture.regent.request(asked.id)).toMatchObject({
          kind: "question",
          state: "replied",
          outcome: "OAuth.",
          endedBy: "alpha/lead",
        });

        yield* piTurn(f.workerProcess, "Fixed the OAuth login.");
        yield* fixture.drain();
        expect(f.leadProcess.prompts).toHaveLength(3);
        expect(f.leadProcess.prompts[2]).toContain("Fixed the OAuth login.");
        expect((yield* fixture.regent.request(f.requestId)).state).toBe("replied");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "The user answers first, and the Parent's later answer is refused with who answered",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const f = yield* family(fixture);
        const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
        expect(f.leadProcess.prompts).toHaveLength(2);

        const human = yield* fixture.verbs.human.answer({ questionId: asked.id, answer: "8080." });
        expect(human).toEqual({ questionId: asked.id, child: "alpha/worker" });
        const late = yield* f.leadLink.answer({ question_id: asked.id, answer: "3000." });
        expect(late).toEqual({
          isError: true,
          text: `Question ${asked.id} was already answered by the human.`,
        });
        const again = yield* rejected(
          fixture.verbs.human.answer({ questionId: asked.id, answer: "9090." }),
        );
        expect(again.error.message).toBe(`Question ${asked.id} was already answered by you.`);

        yield* fixture.drain();
        expect(f.workerProcess.prompts).toHaveLength(2);
        expect(f.workerProcess.prompts[1]).toBe(
          `[regent: the human answered your Question ${asked.id} ("Which port?"). The answer follows.]\n\n8080.`,
        );
      }).pipe(Effect.scoped),
  );

  it.effect("The user's `regent answer <id> -` reads the answer from stdin, in full", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const f = yield* family(fixture);
      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which ports?");
      const { json } = makeCli({ root: fixture.root, stateDir: fixture.stateDir });

      const answered = yield* json(["answer", asked.id, "-"], { stdin: "8080\n9090" });
      expect(answered).toEqual({ questionId: asked.id, child: "alpha/worker" });
      yield* fixture.drain();
      expect(f.workerProcess.prompts[1]).toBe(
        `[regent: the human answered your Question ${asked.id} ("Which ports?"). The answer follows.]\n\n8080\n9090`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("only the Parent that was asked may answer with regent_answer", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const f = yield* family(fixture);
      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
      const other = (yield* fixture.verbs.human.create({
        where: { project: "alpha" },
        name: "other",
      })).thread;
      const otherProcess = yield* fixture.wake(fixture.pi, other.id);
      const otherLink = yield* fixture.linkOf(otherProcess);
      const refused = yield* otherLink.answer({ question_id: asked.id, answer: "1." });
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toContain(`No Request ${asked.id} that you sent or serve`);
      // Nor may the Child answer its own Question.
      const own = yield* f.workerLink.answer({ question_id: asked.id, answer: "2." });
      expect(own).toEqual({
        isError: true,
        text: `Only the Parent that was asked, or the human, can answer Question ${asked.id}.`,
      });
      expect((yield* fixture.regent.request(asked.id)).state).toBe("open");
    }).pipe(Effect.scoped),
  );

  it.effect("question-unanswered opens after the timeout, and answering resolves it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "question_attention_after_seconds = 60\n" });
      const f = yield* family(fixture);
      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
      expect(f.leadProcess.prompts).toHaveLength(2);
      yield* piTurn(f.leadProcess, "Thinking about it.");
      yield* fixture.drain();
      expect(yield* unanswered(fixture)).toEqual([]);

      // The Question's timer is an effect due in 60 seconds: the drain moves the clock to it, and
      // the summary names the time that passed.
      yield* fixture.drain({ advance: true });
      const [item, ...others] = yield* unanswered(fixture);
      expect(others).toEqual([]);
      expect(item).toMatchObject({
        thread: "alpha/worker",
        summary: `alpha/worker asked alpha/lead a Question (${asked.id}) that is still unanswered, because nobody answered it in 1 minute: Which port?`,
        hint: `Read it with \`regent requests\`, and answer it with \`regent answer ${asked.id} "..."\`.`,
        resolvedAt: null,
      });
      // The user is notified, as for any new Attention item.
      expect(fixture.notifier.items).toContainEqual(
        expect.objectContaining({ kind: "question-unanswered" }),
      );

      yield* fixture.verbs.human.answer({ questionId: asked.id, answer: "8080." });
      const [resolved] = yield* unanswered(fixture);
      expect(resolved).toMatchObject({ resolution: "The Question was answered." });
    }).pipe(Effect.scoped),
  );

  it.effect("question-unanswered opens at once when the Parent's Wake budget is spent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const f = yield* family(fixture);
      const first = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "First?");
      expect(f.leadProcess.prompts).toHaveLength(2);
      yield* piTurn(f.leadProcess, "Not now.");
      yield* fixture.drain();
      expect(yield* unanswered(fixture)).toEqual([]);

      // The first Question spent the Parent's only Wake; the second is held.
      yield* fixture.verbs.human.send({ to: { ref: f.worker.id }, body: "Ask again." });
      yield* fixture.drain();
      expect(f.workerProcess.prompts).toHaveLength(2);
      const second = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Second?");
      const items = yield* unanswered(fixture);
      expect(items).toHaveLength(1);
      const [item] = items;
      expect(item!.summary).toContain(
        `(${second.id}) that is still unanswered, because its Parent's Wake budget is spent`,
      );
      expect(item!.summary).not.toContain(first.id);
    }).pipe(Effect.scoped),
  );

  it.effect("question-unanswered opens at once when the Parent is blocked on an Approval", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const f = yield* family(fixture);
      // The Parent is mid-turn, waiting on the user's Approval.
      yield* fixture.verbs.human.send({ to: { ref: f.lead.id }, body: "Write the file." });
      yield* fixture.drain();
      expect(f.leadProcess.prompts).toHaveLength(2);
      yield* f.leadProcess.startTurn;
      yield* f.leadProcess.requestApproval({ requestId: "toolu_1", tool: "Write", input: {} });
      yield* f.leadProcess.handled;
      yield* fixture.drain();
      expect((yield* fixture.regent.show(f.lead.id)).approvals).toHaveLength(1);

      // Its Child sees it blocked, and is not Woken for it.
      const listed = yield* f.workerLink.threads;
      expect(listed.text).toContain("- lead: pi, headless, blocked-on-approval");
      expect(f.workerProcess.prompts).toHaveLength(1);

      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
      const items = yield* unanswered(fixture);
      expect(items).toHaveLength(1);
      const [item] = items;
      expect(item!.summary).toContain(
        `(${asked.id}) that is still unanswered, because its Parent is blocked on an Approval`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a Parent sees its Child blocked on an Approval in regent_threads, unwoken", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const f = yield* family(fixture);
      yield* f.workerProcess.startTurn;
      yield* f.workerProcess.requestApproval({ requestId: "toolu_9", tool: "Bash", input: {} });
      yield* f.workerProcess.handled;
      yield* fixture.drain();
      expect((yield* fixture.regent.show(f.worker.id)).approvals).toHaveLength(1);
      const listed = yield* f.leadLink.threads;
      expect(listed.text).toContain(
        "- worker (your Child): pi, headless, blocked-on-approval (the human answers Approvals; do not wait on it)",
      );
      expect(f.leadProcess.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a parentless Thread's Question goes to the user at once, and they answer it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const solo = (yield* fixture.verbs.human.create({
        where: { project: "alpha" },
        name: "solo",
      })).thread;
      const process = yield* fixture.wake(fixture.pi, solo.id);
      expect(process.spec.hasParent).toBeFalsy();
      const link = yield* fixture.linkOf(process);
      const asked = yield* askAndEnd(fixture, process, link, "Ship it?");
      expect(field(asked.text, "to")).toBe("the human (you have no Parent)");
      // regent_request names the stored `human` responder as the human too.
      expect((yield* link.request({})).text).toMatch(
        new RegExp(`^- ${asked.id} to the human, open \\d+s: Ship it\\?$`, "m"),
      );
      expect((yield* link.request({ request_id: asked.id })).text).toMatch(
        new RegExp(`^Request ${asked.id} \\(question\\) from alpha/solo to the human: open,`),
      );
      const [item] = yield* unanswered(fixture);
      expect(item!.summary).toBe(
        `alpha/solo asked you a Question (${asked.id}) that is still unanswered, because it was asked of you: Ship it?`,
      );
      yield* fixture.verbs.human.answer({ questionId: asked.id, answer: "Yes." });
      yield* fixture.drain();
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toBe(
        `[regent: the human answered your Question ${asked.id} ("Ship it?"). The answer follows.]\n\nYes.`,
      );
      expect((yield* unanswered(fixture))[0]!.resolvedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  // Archive cascades (#50): the asking Child goes with its Parent, so its Question is cancelled.
  it.effect("archiving the Parent archives the asking Child and cancels its Question", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const f = yield* family(fixture);
      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
      expect(f.leadProcess.prompts).toHaveLength(2);
      yield* piTurn(f.leadProcess, "Later.");
      const result = yield* fixture.regent.archive(f.lead.id);
      expect(result.archived.map((thread) => thread.name)).toEqual(["worker", "lead"]);
      expect((yield* fixture.regent.request(asked.id)).state).toBe("cancelled");
      expect(yield* unanswered(fixture)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("stopping the Parent cancels the asking Child's Question once, as the Child's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const f = yield* family(fixture);
      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
      expect(f.leadProcess.prompts).toHaveLength(2);
      yield* piTurn(f.leadProcess, "Later.");
      const result = yield* fixture.dispatch("thread.stop", {}, f.lead.id);
      // The Child, stopped first, cancels the Question it asked. The Parent's part of the stop
      // reads it as ended, so it is no Request the Parent served.
      expect(result).toMatchObject({ cancelled: [f.requestId] });
      expect(yield* fixture.regent.request(asked.id)).toMatchObject({
        state: "cancelled",
        outcome: "Cancelled: the human stopped alpha/worker (with alpha/lead, above it).",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("archiving the Child cancels its Question and clears its Attention item", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "question_attention_after_seconds = 60\n" });
      const f = yield* family(fixture);
      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
      yield* fixture.drain({ advance: true });
      expect(yield* unanswered(fixture)).toHaveLength(1);
      yield* fixture.regent.archive(f.worker.id);
      expect(yield* fixture.regent.request(asked.id)).toMatchObject({ state: "cancelled" });
      const [item] = yield* unanswered(fixture);
      expect(item!.resolution).toBe("The Question was cancelled.");
      const late = yield* f.leadLink.answer({ question_id: asked.id, answer: "8080." });
      expect(late.text).toBe(
        `Question ${asked.id} was cancelled: The Thread that asked it was archived.`,
      );
    }).pipe(Effect.scoped),
  );
});

describe("Questions across a Daemon crash", () => {
  it.effect("a Question's timer survives a crash, and the user can still answer it", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const options = { dirs, config: "question_attention_after_seconds = 60\n" };
      const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
      const first = yield* setupDelegate(options).pipe(Scope.provide(scope));
      const f = yield* family(first).pipe(Scope.provide(scope));
      const asked = yield* askAndEnd(first, f.workerProcess, f.workerLink, "Which port?");
      const image = yield* crashImage(dirs.stateDir);
      yield* Scope.close(scope, Exit.void);
      yield* image.restore;
      const next = yield* setupDelegate(options);

      // The restarted Daemon keeps the Question's timer: the drain moves the clock to it.
      yield* next.drain({ advance: true });
      const items = yield* unanswered(next);
      expect(items).toHaveLength(1);
      expect(items[0]!.summary).toContain(
        `(${asked.id}) that is still unanswered, because nobody answered it in 1 minute`,
      );
      yield* next.verbs.human.answer({ questionId: asked.id, answer: "8080." });
      yield* next.drain();
      const worker = next.pi.processes.findLast((p) => p.spec.threadId === f.worker.id);
      expect(worker?.prompts).toHaveLength(1);
      expect(worker!.prompts[0]).toContain(`answered your Question ${asked.id}`);
    }).pipe(Effect.scoped),
  );
});

describe("The answer verb", () => {
  it.effect("answers as a named Thread, addressed to the Thread that asked", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const f = yield* family(fixture);
      const asked = yield* askAndEnd(fixture, f.workerProcess, f.workerLink, "Which port?");
      expect(f.leadProcess.prompts).toHaveLength(2);

      const lead = fixture.verbs.of(f.leadProcess);
      const answered = yield* lead.answer({ questionId: asked.id, answer: "8080." });
      expect(answered).toEqual({ questionId: asked.id, child: "alpha/worker" });
      expect(yield* fixture.regent.request(asked.id)).toMatchObject({
        state: "replied",
        outcome: "8080.",
        endedBy: "alpha/lead",
      });
      // The user's later answer is the Daemon's rejection, worded for the user.
      const late = yield* rejected(
        fixture.verbs.human.answer({ questionId: asked.id, answer: "1." }),
      );
      expect(late.error.message).toBe(`Question ${asked.id} was already answered by alpha/lead.`);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fails with NoSuchQuestion for a Request that is not a Question, as the user or a Thread",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const f = yield* family(fixture);
        const asHuman = yield* Effect.flip(
          fixture.verbs.human.answer({ questionId: f.requestId, answer: "Yes." }),
        );
        expect(asHuman).toMatchObject({ _tag: "NoSuchQuestion", reference: f.requestId });
        const asLead = yield* Effect.flip(
          fixture.verbs.of(f.leadProcess).answer({ questionId: f.requestId, answer: "Yes." }),
        );
        expect(asLead).toMatchObject({ _tag: "NoSuchQuestion", reference: f.requestId });
        expect((yield* fixture.regent.request(f.requestId)).state).toBe("open");
        // The agent tool words it for the agent.
        expect(yield* f.leadLink.answer({ question_id: f.requestId, answer: "Yes." })).toEqual({
          isError: true,
          text: `${f.requestId} is not a Question.`,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("a reference that matches no Request is the Daemon's rejection", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const missing = yield* rejected(
        fixture.verbs.human.answer({ questionId: "q-1", answer: "x" }),
      );
      expect(missing.error.message).toBe("No Request q-1.");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Hook before it reaches the Daemon (ADR-0015)", () =>
    Effect.gen(function* () {
      const hook = Verbs.make({ kind: "hook", credential: "c" }, () => Effect.die("not reached"));
      const refused = yield* Effect.flip(hook.answer({ questionId: "q-1", answer: "x" }));
      expect(refused).toMatchObject({ _tag: "WrongSpeaker" });
    }),
  );

  it.effect("fails with SessionUnknown while an Adapter does not know its session", () =>
    Effect.gen(function* () {
      const early = Verbs.make(
        { kind: "agent", threadId: "t-1", credentials: () => undefined },
        () => Effect.die("not reached"),
      );
      const refused = yield* Effect.flip(early.answer({ questionId: "q-1", answer: "x" }));
      expect(refused).toMatchObject({ _tag: "SessionUnknown" });
    }),
  );
});
