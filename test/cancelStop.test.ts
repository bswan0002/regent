/**
 * Cancel, stop, and cascades (#50), driven over the Daemon socket as the CLI and the Adapters
 * drive them. Fake pi Drivers play every Thread.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { setupAttach } from "./attachFixture.ts";
import { type DelegateFixture, setupDelegate, single } from "./delegateFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { crashImage, rejected, tempStateDir } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";

/** Field `key` of a tool reply's `key: value` lines. */
const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

/** Plays one pi turn on a prompt it was handed: start, then end with `text`. */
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

/** A Thread with a live process and Adapter, idle after its first turn. */
const agent = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: name }))
      .thread;
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** A Child that `parent` delegated to, with its Request delivered and its Adapter. */
const childOf = (
  fixture: DelegateFixture,
  parent: Effect.Success<ReturnType<typeof agent>>,
  name: string,
  task = `Work as ${name}.`,
) =>
  Effect.gen(function* () {
    const reply = yield* parent.link.delegate({ task, name });
    expect(reply.isError).toBe(false);
    const thread = yield* fixture.regent.show(name);
    const process = yield* fixture.processOf(fixture.pi, thread.id);
    yield* waitFor(() => process.prompts.length === 1);
    const link = yield* fixture.linkOf(process);
    return { thread, process, link, requestId: field(reply.text, "request_id")! };
  });

/** lead → mid → leaf, each Child mid-turn on its Request. */
const tree = (fixture: DelegateFixture) =>
  Effect.gen(function* () {
    const lead = yield* agent(fixture, "lead");
    const mid = yield* childOf(fixture, lead, "mid", "Plan the release.\nThen delegate.");
    yield* mid.process.startTurn;
    const leaf = yield* childOf(
      fixture,
      { ...mid, thread: mid.thread, process: mid.process, link: mid.link },
      "leaf",
      "Write the changelog.",
    );
    yield* mid.process.endTurn("completed", "Asked leaf.");
    yield* mid.process.handled;
    yield* leaf.process.startTurn;
    yield* leaf.process.handled;
    return { lead, mid, leaf };
  });

describe("stop", () => {
  it.effect(
    "Ben stopping a Parent stops its subtree depth first and cancels every Request in it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { regent } = fixture;
        const { lead, mid, leaf } = yield* tree(fixture);

        const result = (yield* fixture.verbs.ben.stop({
          thread: { ref: lead.thread.id },
          reason: "Plans changed",
        })).stopped;
        expect(result).toEqual({
          stopped: [
            { id: leaf.thread.id, thread: "alpha/leaf" },
            { id: mid.thread.id, thread: "alpha/mid" },
            { id: lead.thread.id, thread: "alpha/lead" },
          ],
          cancelled: [leaf.requestId, mid.requestId],
        });
        // leaf's running turn is interrupted; it ends that way and nothing starts after it.
        yield* waitFor(() => leaf.process.interrupts === 1);
        yield* leaf.process.endTurn("interrupted", "Half a changelog.");
        yield* leaf.process.handled;
        yield* settle;

        for (const request of [mid.requestId, leaf.requestId]) {
          expect(yield* regent.request(request)).toMatchObject({
            state: "cancelled",
            endedBy: "ben",
          });
        }
        expect(yield* regent.request(leaf.requestId)).toMatchObject({
          outcome:
            "Cancelled: the human stopped alpha/leaf (with alpha/lead, above it): Plans changed.",
        });
        // Everyone in the subtree stopped with it, so no one is told by a Wake.
        expect(lead.process.prompts).toHaveLength(1);
        expect(mid.process.prompts).toHaveLength(1);
        expect(leaf.process.prompts).toHaveLength(1);
        // Live and idle, not archived.
        for (const name of ["lead", "mid", "leaf"]) {
          const shown = yield* regent.show(name);
          expect(shown.archivedAt).toBeNull();
          expect(shown.turnState === "idle" || shown.turnState === "cut-off").toBe(true);
        }
        // Ben's inbox: nothing, since he stopped them himself.
        expect(yield* regent.inbox()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("the stopped Thread's next Wake opens with a note saying who stopped it and why", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, mid } = yield* tree(fixture);
      yield* fixture.verbs.ben.stop({ thread: { ref: lead.thread.id }, reason: "Plans changed" });
      yield* settle;
      expect(mid.process.prompts).toHaveLength(1);

      // Its Inbox waits for Ben; his Message Wakes it, and the note comes first.
      const sent = (yield* fixture.verbs.ben.send({
        to: { ref: mid.thread.id },
        body: "What were you doing?",
      })).sent;
      expect(sent).toMatchObject({ outcome: "woke" });
      yield* waitFor(() => mid.process.prompts.length === 2);
      expect(mid.process.prompts[1]).toBe(
        `[regent: the human stopped you with alpha/lead, above you: Plans changed. Request ${mid.requestId} from alpha/lead ("Plan the release.") was cancelled: do not continue it. Your Request ${(yield* fixture.regent.requests(true)).find((r) => r.responder === "alpha/leaf")!.id} to alpha/leaf ("Write the changelog.") was cancelled with it.]\n\nWhat were you doing?`,
      );
      // Only once.
      yield* piTurn(mid.process, "I was planning.");
      yield* fixture.verbs.ben.send({ to: { ref: mid.thread.id }, body: "Thanks." });
      yield* waitFor(() => mid.process.prompts.length === 3);
      expect(mid.process.prompts[2]).toBe("Thanks.");
    }).pipe(Effect.scoped),
  );

  it.effect("a Thread's Messages wait while it is stopped, until Ben speaks to it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, mid } = yield* tree(fixture);
      yield* fixture.verbs.ben.stop({ thread: { ref: mid.thread.id } });
      // lead is not stopped, but its Messages to mid now wait.
      const sent = yield* lead.link.send({ to: "mid", body: "Status?" });
      expect(sent.text).toContain("the Thread was stopped");
      yield* settle;
      expect(mid.process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a Thread above in the Parent chain may stop, and its requester below hears", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, mid, leaf } = yield* tree(fixture);
      const budget = (yield* fixture.regent.show("mid")).wakeBudgetLeft;
      const stopped = yield* lead.link.stop({ thread: "leaf", reason: "Not needed" });
      expect(stopped.isError).toBe(false);
      expect(stopped.text).toBe(
        `stopped: alpha/leaf (each stays live and idle)\ncancelled: ${leaf.requestId}`,
      );
      // mid sent the Request lead cancelled: a notice Wakes it like a Reply, free.
      yield* waitFor(() => mid.process.prompts.length === 2);
      expect(mid.process.prompts[1]).toBe(
        `[regent: Your Request ${leaf.requestId} to Thread "leaf" ("Write the changelog.") was cancelled.]\n\nCancelled: alpha/lead stopped alpha/leaf: Not needed.`,
      );
      expect((yield* fixture.regent.show("mid")).wakeBudgetLeft).toBe(budget);
      // lead stopped it, so lead is not Woken.
      yield* settle;
      expect(lead.process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("only the Parent chain or Ben may stop a Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, mid, leaf } = yield* tree(fixture);
      const other = yield* agent(fixture, "other");

      const sibling = yield* other.link.stop({ thread: "leaf" });
      expect(sibling.isError).toBe(true);
      expect(sibling.text).toBe(
        "Only the human or a Thread above alpha/leaf in its Parent chain may stop it, and you are not above it.",
      );
      const upward = yield* leaf.link.stop({ thread: "mid" });
      expect(upward.isError).toBe(true);
      expect(upward.text).toContain("you are not above it");
      const self = yield* mid.link.stop({ thread: "mid" });
      expect(self.isError).toBe(true);
      expect(self.text).toContain("cannot stop itself");
      // Nothing changed.
      expect((yield* fixture.regent.requests()).map((r) => r.state)).toEqual(["open", "open"]);
      expect(leaf.process.interrupts).toBe(0);
      expect(lead.process.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );
});

describe("regent_cancel", () => {
  it.effect("the requester cancels: its responder stops, and the requester is not Woken", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const child = yield* childOf(fixture, lead, "worker");
      yield* child.process.startTurn;

      const cancelled = yield* lead.link.cancel({ request_id: child.requestId, reason: "Done" });
      expect(cancelled.text).toBe(
        `status: cancelled\nrequest_id: ${child.requestId}\nstopped: alpha/worker (each stays live and idle)`,
      );
      yield* waitFor(() => child.process.interrupts === 1);
      // A Reply produced after the cancel is recorded on the turn, never delivered.
      yield* child.process.endTurn("completed", "Late answer.");
      yield* child.process.handled;
      yield* settle;
      expect(lead.process.prompts).toHaveLength(1);
      expect(yield* fixture.regent.request(child.requestId)).toMatchObject({
        state: "cancelled",
        endedBy: "alpha/lead",
        outcome: "Cancelled: alpha/lead stopped alpha/worker: Done.",
      });
      const shown = yield* fixture.regent.show("worker");
      expect(shown.recentTurns[0]).toMatchObject({ finalText: "Late answer." });

      const again = yield* lead.link.cancel({ request_id: child.requestId });
      expect(again.text).toBe(
        `status: already cancelled\nrequest_id: ${child.requestId}\nOutcome:\nCancelled: alpha/lead stopped alpha/worker: Done.`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a Request that already replied reports its Reply, and nothing is stopped", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const child = yield* childOf(fixture, lead, "worker");
      yield* piTurn(child.process, "42.");
      yield* waitFor(() => lead.process.prompts.length === 2);

      const late = yield* lead.link.cancel({ request_id: child.requestId });
      expect(late.text).toBe(
        `status: already replied\nrequest_id: ${child.requestId}\nReply:\n42.`,
      );
      expect(child.process.interrupts).toBe(0);
      const sent = (yield* fixture.verbs.ben.send({
        to: { ref: child.thread.id },
        body: "One more thing.",
      })).sent;
      expect(sent).toMatchObject({ outcome: "woke" });
    }).pipe(Effect.scoped),
  );

  it.effect("cancelling ends the responder's open Question too, quietly", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const child = yield* childOf(fixture, lead, "worker");
      yield* child.process.startTurn;
      const asked = yield* child.link.ask({ question: "Which branch?" });
      const questionId = field(asked.text, "question_id")!;
      yield* child.process.endTurn("completed", "I asked.");
      yield* child.process.handled;
      yield* waitFor(() => lead.process.prompts.length === 2);
      yield* piTurn(lead.process, "Never mind the work.");

      yield* lead.link.cancel({ request_id: child.requestId });
      expect(yield* fixture.regent.request(questionId)).toMatchObject({ state: "cancelled" });
      yield* settle;
      expect(lead.process.prompts).toHaveLength(2);
      expect(child.process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("only the requester may cancel", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const child = yield* childOf(fixture, lead, "worker");
      const other = yield* agent(fixture, "other");
      for (const link of [other.link, child.link]) {
        const refused = yield* link.cancel({ request_id: child.requestId });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain("Only a Request's requester may cancel it");
      }
      expect((yield* fixture.regent.request(child.requestId)).state).toBe("open");
    }).pipe(Effect.scoped),
  );
});

describe("archive", () => {
  it.effect("archiving a Parent archives its Children first, and lists every Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, mid, leaf } = yield* tree(fixture);
      const result = yield* fixture.regent.archive(lead.thread.id);
      expect(result.archived.map((thread) => thread.name)).toEqual(["leaf", "mid", "lead"]);
      yield* waitFor(() => [lead, mid, leaf].every(({ process }) => process.stopRequested));
      expect(yield* fixture.regent.list()).toEqual([]);
      for (const request of [mid.requestId, leaf.requestId]) {
        expect((yield* fixture.regent.request(request)).state).toBe("failed");
      }
      expect((yield* fixture.regent.request(leaf.requestId)).outcome).toContain(
        "alpha/leaf was archived with alpha/lead, above it, before it replied.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses, archiving nothing, when a Thread below is Attached", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread: lead } = yield* idleThread;
      const result = single(
        (yield* verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Investigate.",
          name: "kid",
          parent: { ref: lead.id },
        })).delegated,
      );
      yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === result.thread.id));
      const kid = fake.processes.findLast((p) => p.spec.threadId === result.thread.id)!;
      yield* waitFor(() => kid.prompts.length === 1);
      yield* piTurn(kid, "Halfway.", "interrupted");
      yield* attachRunning(result.thread.id);
      const refused = yield* rejected(regent.archive(lead.id));
      expect(refused.error.message).toMatch(
        /^Archiving alpha\/\S+ archives the Threads below it, and alpha\/kid is Attached\. Close its TUI, then archive it\.$/,
      );
      expect((yield* regent.show(lead.id)).archivedAt).toBeNull();
    }).pipe(Effect.scoped),
  );
});

describe("a dead responder fails its Request", () => {
  it.effect("at the crash-loop cap, with the reason and its last assistant message", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const child = yield* childOf(fixture, lead, "worker");
      yield* piTurn(child.process, "Found the bug in parser.ts.", "interrupted");
      yield* fixture.verbs.ben.send({ to: { ref: child.thread.id }, body: "Keep going." });
      yield* waitFor(() => child.process.prompts.length === 2);
      yield* child.process.startTurn;
      yield* child.process.handled;
      const processes = () =>
        fixture.pi.processes.filter((p) => p.spec.threadId === child.thread.id);
      for (let i = 0; i < 3; i++) {
        const count = processes().length;
        yield* processes().at(-1)!.exit(1);
        yield* waitFor(
          () => processes().length === count + 1 && processes().at(-1)!.prompts.length > 0,
        );
        yield* processes().at(-1)!.startTurn;
        yield* processes().at(-1)!.handled;
      }
      yield* processes().at(-1)!.exit(1);

      yield* waitFor(() => lead.process.prompts.length === 2);
      expect(lead.process.prompts[1]).toContain(`Your Request ${child.requestId}`);
      expect(lead.process.prompts[1]).toContain("failed");
      expect(lead.process.prompts[1]).toContain(
        "alpha/worker lost its process 4 times within 5 minutes",
      );
      expect(lead.process.prompts[1]).toContain("Found the bug in parser.ts.");
      expect((yield* fixture.regent.request(child.requestId)).state).toBe("failed");
    }).pipe(Effect.scoped),
  );

  it.effect("on a lost session regent cannot re-seed by itself (on hold)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const child = yield* childOf(fixture, lead, "worker");
      yield* piTurn(child.process, "Half done.", "interrupted");
      yield* child.process.exit(0);
      yield* eventually(fixture.regent.show(child.thread.id), (detail) => detail.lease === null);
      fixture.pi.loseSession(child.process.sessionRef, yield* Clock.currentTimeMillis);

      yield* fixture.verbs.ben.send({ to: { ref: child.thread.id }, body: "Carry on." });
      yield* waitFor(() => lead.process.prompts.length === 2);
      expect(lead.process.prompts[1]).toContain("failed");
      expect(lead.process.prompts[1]).toContain("is on hold until its session is replaced");
      expect(lead.process.prompts[1]).toContain("Half done.");
      expect((yield* fixture.regent.request(child.requestId)).state).toBe("failed");
    }).pipe(Effect.scoped),
  );
});

describe("a stop across a Daemon crash", () => {
  it.effect("a requester stopped by someone else hears once, after the restart", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
      const first = yield* setupAttach({ dirs }).pipe(Scope.provide(scope));
      const lead = (yield* first.verbs.ben.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const result = single(
        (yield* first.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Survive.",
          parent: { ref: lead.id },
        })).delegated,
      );
      yield* waitFor(() => first.fake.processes.some((p) => p.spec.threadId === result.thread.id));
      const kid = first.fake.processes.findLast((p) => p.spec.threadId === result.thread.id)!;
      yield* waitFor(() => kid.prompts.length === 1);
      yield* first.verbs.ben.stop({ thread: { ref: result.thread.id }, reason: "Halt" });
      // The crash may fall before or after the notice was queued: either way it goes once.
      const image = yield* crashImage(dirs.stateDir);
      yield* Scope.close(scope, Exit.void);
      yield* image.restore;
      const next = yield* setupAttach({ dirs });

      expect(
        yield* next.regent.query("request.get", { requestId: result.requestId }),
      ).toMatchObject({ state: "cancelled" });
      yield* waitFor(() => next.fake.processes.some((p) => p.spec.threadId === lead.id));
      const parent = next.fake.processes.findLast((p) => p.spec.threadId === lead.id)!;
      yield* waitFor(() => parent.prompts.length === 1);
      expect(parent.prompts[0]).toContain("was cancelled.");
      expect(parent.prompts[0]).toContain("Cancelled: the human stopped alpha/");
      yield* settle;
      expect(parent.prompts).toHaveLength(1);
      expect(next.fake.processes.filter((p) => p.spec.threadId === result.thread.id)).toHaveLength(
        0,
      );
    }).pipe(Effect.scoped),
  );
});
