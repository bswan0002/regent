/**
 * Agent-to-agent messaging and attention items (ticket #6), driven over the daemon socket as
 * the CLI and the adapters drive it. The adapters' shared `AgentLink` plays each agent's tool
 * calls; fake drivers stand in for the harnesses, and a fake notifier records new attention items.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import {
  LegacyHumanInbox,
  LegacyHumanInboxRead,
  LegacyHumanReceive,
} from "../src/attention/operations.ts";
import { BUILD_VERSION, PROTOCOL_VERSION } from "../src/protocol.ts";
import { setupMessaging } from "./messagingFixture.ts";

describe("agent-to-agent messaging", () => {
  it.effect("two headless Threads exchange Messages by name, and each wakes the other", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;

      const processA = yield* wake(a.id);
      const linkA = yield* linkOf(processA);
      const sent = yield* linkA.send({ to: "b", body: "Can you review my diff?" });
      expect(sent).toEqual({
        isError: false,
        text: expect.stringMatching(/^Delivered: b was idle and woke to read your Message/),
      });

      // b had no process: the Message woke it, with a sender envelope.
      yield* drain();
      const processB = fake.processes.find((p) => p.spec.threadId === b.id)!;
      expect(processB.prompts).toHaveLength(1);
      expect(processB.prompts[0]).toBe(
        '[regent: Thread "a" in project "alpha" sent this Message, not the human. Answer it with regent_send to "a".]\n\nCan you review my diff?',
      );

      // a finishes its turn and goes idle; b's answer wakes it.
      yield* processA.startTurn;
      yield* processA.endTurn("completed", "Asked b.");
      yield* processA.handled;
      const linkB = yield* linkOf(processB);
      yield* processB.startTurn;
      const answered = yield* linkB.send({ to: "a", body: "Looks good." });
      expect(answered.text).toMatch(/^Delivered: a was idle and woke/);
      yield* drain();
      expect(processA.prompts).toHaveLength(2);
      expect(processA.prompts[1]).toContain('Thread "b" in project "alpha"');
      expect(processA.prompts[1]).toContain("Looks good.");

      // Stored by id, shown by name.
      const shown = yield* regent.show(a.id);
      expect(shown.recentMessages[0]).toMatchObject({
        sender: "alpha/b",
        senderThreadId: b.id,
        body: "Looks good.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a Message to a busy Thread is queued, and the send says so", () =>
    Effect.gen(function* () {
      const { regent, verbs, drain, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const processA = yield* wake(a.id);
      const processB = yield* wake(b.id);
      yield* processB.startTurn;
      yield* processB.handled;
      yield* drain();
      expect((yield* regent.show(b.id)).turnState).toBe("working");
      const sent = yield* (yield* linkOf(processA)).send({ to: "b", body: "When you are done." });
      expect(sent.text).toMatch(/^Queued: b is mid-turn/);
    }).pipe(Effect.scoped),
  );

  it.effect("Messages queued from an agent and from human go out together in one prompt", () =>
    Effect.gen(function* () {
      const { regent, verbs, drain, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const processA = yield* wake(a.id);
      const processB = yield* wake(b.id);
      yield* processB.startTurn;
      yield* processB.handled;
      yield* drain();
      expect((yield* regent.show(b.id)).turnState).toBe("working");
      yield* (yield* linkOf(processA)).send({ to: "b", body: "From a." });
      yield* verbs.human.send({ to: { ref: b.id }, body: "From the user." });
      yield* processB.endTurn("completed");
      yield* processB.handled;
      yield* drain();
      expect(processB.prompts).toHaveLength(2);
      // envelope.test owns the prompt's wording.
      expect(processB.prompts[1]).toContain("From a.");
      expect(processB.prompts[1]).toContain("From the user.");
    }).pipe(Effect.scoped),
  );

  it.effect("addresses another project's Thread as project/name, and fails an unknown name", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const far = (yield* verbs.human.create({ where: { project: "beta" }, name: "far" })).thread;
      const link = yield* linkOf(yield* wake(a.id));

      const unknown = yield* link.send({ to: "fra", body: "hi" });
      expect(unknown).toEqual({
        isError: true,
        text: expect.stringContaining('No live Thread named "fra" in project "alpha"'),
      });
      const sent = yield* link.send({ to: "beta/far", body: "hi" });
      expect(sent.text).toMatch(/^Delivered: beta\/far was idle/);
      yield* drain();
      const processFar = fake.processes.find((p) => p.spec.threadId === far.id)!;
      expect(processFar.prompts).toHaveLength(1);
      expect(processFar.prompts[0]).toContain('regent_send to "alpha/a"');
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a sender that cannot prove its Thread, and a Thread messaging itself", () =>
    Effect.gen(function* () {
      const { verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      yield* verbs.human.create({ where: { project: "alpha" }, name: "b" });
      const processA = yield* wake(a.id);

      const forged = yield* linkOf(processA, { token: "0".repeat(64) });
      expect((yield* forged.send({ to: "b", body: "hi" })).text).toContain(
        "Regent token does not belong to the process that holds the Thread's lease",
      );
      // A harness started from the agent's shell inherits the token but runs its own session.
      const nested = yield* linkOf(processA, { session: () => "/fake/sessions/nested.jsonl" });
      expect((yield* nested.send({ to: "b", body: "hi" })).text).toContain(
        "cannot act for that agent's Thread",
      );
      const self = yield* linkOf(processA);
      expect((yield* self.send({ to: "a", body: "hi" })).text).toContain(
        "cannot send a Message to itself",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("regent_threads lists the project's Threads with mode and turn state, and human", () =>
    Effect.gen(function* () {
      const { verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      yield* verbs.human.create({ where: { project: "alpha" }, name: "b" });
      yield* verbs.human.create({ where: { project: "beta" }, name: "elsewhere" });
      const listed = yield* (yield* linkOf(yield* wake(a.id))).threads;
      expect(listed.isError).toBe(false);
      expect(listed.text.split("\n")).toEqual([
        "Threads in project alpha:",
        "- human: the human. Always reachable: a Message to human goes to the human's inbox and notifies them.",
        expect.stringMatching(/^- a \(you\): pi, headless, working, \d+ waiting/),
        "- b: pi, headless, idle, 0 waiting in its inbox; role general",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("regent_send before the adapter knows its session", () => {
  it.effect("says so before it checks the Message, without reaching the daemon", () =>
    Effect.gen(function* () {
      const link = AgentLink.make({
        socketPath: "/nonexistent/regent.sock",
        threadId: "t-1",
        token: "token",
        harness: "pi",
        session: () => undefined,
      });
      for (const args of [
        { to: "b", body: "" },
        { to: "b", body: "hi", mode: "shout" },
        { to: "human", body: "hi" },
      ]) {
        expect(yield* link.send(args)).toEqual({
          isError: true,
          text: "The adapter does not know its harness session yet.",
        });
      }
    }),
  );

  it.effect(
    "regent_ask, regent_cancel and regent_fail refuse with the same text, and the context reminder answers nothing without a warning",
    () =>
      Effect.gen(function* () {
        const levels: Array<string> = [];
        const logger = Logger.make(({ logLevel }) => {
          levels.push(logLevel);
        });
        yield* Effect.gen(function* () {
          const link = AgentLink.make({
            socketPath: "/nonexistent/regent.sock",
            threadId: "t-1",
            token: "token",
            harness: "pi",
            session: () => undefined,
          });
          const refusal = {
            isError: true,
            text: "The adapter does not know its harness session yet.",
          };
          expect(yield* link.ask({ question: "Which base?" })).toEqual(refusal);
          expect(yield* link.cancel({ request_id: "r-1" })).toEqual(refusal);
          expect(yield* link.fail({ reason: "stuck" })).toEqual(refusal);
          expect(yield* link.contextReminder("compact")).toBeUndefined();
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
        expect(levels.filter((level) => level === "Warn" || level === "Error")).toEqual([]);
      }),
  );
});

describe("Messages to human", () => {
  it.effect(
    "are delivered to the user's inbox, never offline, and raise one attention item each",
    () =>
      Effect.gen(function* () {
        const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
        const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
        const link = yield* linkOf(yield* wake(a.id));

        const sent = yield* link.send({ to: "human", body: "I need a decision on the schema." });
        expect(sent).toEqual({
          isError: false,
          text: expect.stringMatching(/^Delivered to the human's inbox/),
        });
        const notified = yield* notifier.next;
        expect(notified).toMatchObject({
          kind: "message-to-human",
          thread: "alpha/a",
          summary: "alpha/a sent you a Message: I need a decision on the schema.",
          hint: 'Read it with `regent inbox`, or answer with `regent send alpha/a "..."`.',
        });
        expect(yield* regent.attention()).toEqual([
          expect.objectContaining({ id: notified.id, resolvedAt: null }),
        ]);
        const inbox = yield* regent.inbox();
        expect(inbox).toEqual([
          expect.objectContaining({ from: "alpha/a", body: "I need a decision on the schema." }),
        ]);

        // Reading it resolves its item.
        yield* regent.readInbox([inbox[0]!.id]);
        expect(yield* regent.attention()).toEqual([]);
        expect(yield* regent.inbox()).toEqual([]);
        expect(yield* regent.attention(true)).toEqual([
          expect.objectContaining({ id: notified.id, resolution: "You read the Message." }),
        ]);
        expect(notifier.items).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("reach the human the same way addressed to human or to ben, the old address", () =>
    Effect.gen(function* () {
      const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const link = yield* linkOf(yield* wake(a.id));

      const toHuman = yield* link.send({ to: "human", body: "Sent to human." });
      const toOldAddress = yield* link.send({ to: "ben", body: "Sent to the old address." });
      for (const sent of [toHuman, toOldAddress]) {
        expect(sent).toEqual({
          isError: false,
          text: expect.stringMatching(/^Delivered to the human's inbox \(human:/),
        });
      }
      const notified = [yield* notifier.next, yield* notifier.next];
      expect(notified).toEqual([
        expect.objectContaining({
          kind: "message-to-human",
          thread: "alpha/a",
          summary: "alpha/a sent you a Message: Sent to human.",
        }),
        expect.objectContaining({
          kind: "message-to-human",
          thread: "alpha/a",
          summary: "alpha/a sent you a Message: Sent to the old address.",
        }),
      ]);
      expect(yield* regent.inbox()).toEqual([
        expect.objectContaining({ from: "alpha/a", body: "Sent to human." }),
        expect.objectContaining({ from: "alpha/a", body: "Sent to the old address." }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reach the human from an older adapter, and an older CLI reads them (#477)", () =>
    Effect.gen(function* () {
      const { dispatch, notifier, query, regent, verbs, wake } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const process = yield* wake(a.id);
      // An adapter from before #477 sends the command under its old name.
      const sent = yield* dispatch(
        LegacyHumanReceive,
        {
          from: {
            threadId: a.id,
            token: process.spec.env["REGENT_TOKEN"]!,
            session: process.sessionRef,
          },
          body: "From an older adapter.",
        },
        a.id,
      );
      expect(sent).toEqual({ messageId: expect.stringMatching(/^human:/), outcome: "delivered" });
      expect(yield* notifier.next).toMatchObject({ kind: "message-to-human", thread: "alpha/a" });

      // A CLI from before #477 reads the inbox and marks it read under the old names.
      const { messages } = yield* query(LegacyHumanInbox, {});
      expect(messages).toEqual([
        expect.objectContaining({ id: sent.messageId, body: "From an older adapter." }),
      ]);
      expect(yield* dispatch(LegacyHumanInboxRead, { messageIds: [sent.messageId] })).toEqual({
        read: [sent.messageId],
      });
      expect(yield* regent.inbox()).toEqual([]);
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("stay open while unread, even after the user messages the Thread", () =>
    Effect.gen(function* () {
      const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const link = yield* linkOf(yield* wake(a.id));
      yield* link.send({ to: "human", body: "Question one." });
      yield* link.send({ to: "human", body: "Question two." });
      yield* notifier.next;
      yield* notifier.next;
      expect(yield* regent.attention()).toHaveLength(2);

      // Attention and the inbox agree: both clear only when the user reads the Messages.
      yield* verbs.human.send({ to: { ref: a.id }, body: "Answers: yes and no." });
      expect(yield* regent.attention()).toHaveLength(2);
      const inbox = yield* regent.inbox();
      expect(inbox).toHaveLength(2);
      yield* regent.readInbox(inbox.map((message) => message.id));
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("Adapter handshakes", () => {
  it.effect(
    "an adapter on another protocol goes inert and raises one attention item, which a matching adapter resolves",
    () =>
      Effect.gen(function* () {
        const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
        const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
        const processA = yield* wake(a.id);

        const stale = yield* linkOf(processA, { protocol: PROTOCOL_VERSION - 1 });
        const state = yield* stale.handshake;
        expect(state).toMatchObject({ state: "inert" });
        const item = yield* notifier.next;
        expect(item).toMatchObject({ kind: "adapter-mismatch", thread: "alpha/a" });
        expect(item.summary).toContain(`protocol ${PROTOCOL_VERSION - 1}`);
        expect((yield* stale.send({ to: "human", body: "hi" })).text).toMatch(
          /^Regent's adapter is inert in this session/,
        );

        // Another stale adapter does not stack a second item.
        const newer = yield* linkOf(processA, { protocol: PROTOCOL_VERSION + 1 });
        expect(yield* newer.handshake).toMatchObject({ state: "inert" });
        expect(yield* regent.attention()).toEqual([expect.objectContaining({ id: item.id })]);

        const current = yield* linkOf(processA);
        expect(yield* current.handshake).toEqual({ state: "connected" });
        expect(yield* regent.attention()).toEqual([]);
        expect(notifier.items).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "an adapter on another build but the same protocol works normally, and the daemon logs it once",
    () =>
      Effect.gen(function* () {
        const lines: Array<string> = [];
        const logger = Logger.make(({ message }) => {
          lines.push((message as ReadonlyArray<unknown>).map(String).join(" "));
        });
        yield* Effect.gen(function* () {
          const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
          const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
          yield* verbs.human.create({ where: { project: "alpha" }, name: "b" });
          const processA = yield* wake(a.id);

          // As after a `git pull` with the daemon still running.
          const pulled = yield* linkOf(processA, { build: "newer-build" });
          expect(yield* pulled.handshake).toEqual({ state: "connected" });
          expect((yield* pulled.send({ to: "b", body: "hi" })).text).toMatch(/^Delivered: b/);
          const again = yield* linkOf(processA, { build: "newer-build" });
          expect(yield* again.handshake).toEqual({ state: "connected" });

          expect(yield* regent.attention()).toEqual([]);
          expect(notifier.items).toEqual([]);
          expect(BUILD_VERSION).not.toBe("newer-build");
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
        expect(
          lines.filter((line) => line.includes("a different Regent build than the daemon")),
        ).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("archiving the Thread resolves its adapter's item", () =>
    Effect.gen(function* () {
      const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const stale = yield* linkOf(yield* wake(a.id), { protocol: PROTOCOL_VERSION - 1 });
      yield* stale.handshake;
      yield* notifier.next;
      yield* regent.archive(a.id);
      expect(yield* regent.attention()).toEqual([]);
      expect(yield* regent.attention(true)).toEqual([
        expect.objectContaining({ resolution: "The Thread was archived." }),
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("Attention items for failures", () => {
  it.effect("a delivery that fails every retry raises an item; a later delivery resolves it", () =>
    Effect.gen(function* () {
      const { fake, notifier, regent, verbs, drain } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      fake.failNextStarts(5);
      yield* verbs.human.send({ to: { ref: a.id }, body: "This will fail." });
      // Backoff waits on the TestClock: the drain moves it to each retry.
      yield* drain({ advance: true });
      expect(fake.processes).toEqual([]);
      expect(notifier.items).toHaveLength(1);
      expect(notifier.items[0]).toMatchObject({ kind: "headless-failure", thread: "alpha/a" });

      yield* verbs.human.send({ to: { ref: a.id }, body: "This one works." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      expect(fake.latest.prompts).toHaveLength(1);
      const items = yield* regent.attention(true);
      expect(items).toEqual([
        expect.objectContaining({
          kind: "headless-failure",
          resolution: "A later delivery reached the Thread.",
        }),
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("Headless dialogs", () => {
  it.effect(
    "a dialog the driver cancelled raises an item, which the user's next Message clears",
    () =>
      Effect.gen(function* () {
        const { notifier, regent, verbs, wake } = yield* setupMessaging;
        const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
        const processA = yield* wake(a.id);
        yield* processA.dialog("confirm", "Delete the branch?");
        expect(yield* notifier.next).toMatchObject({
          kind: "dialog-cancelled",
          summary: expect.stringContaining("a confirm dialog: Delete the branch?"),
        });
        yield* verbs.human.send({ to: { ref: a.id }, body: "Yes, delete it." });
        expect(yield* regent.attention()).toEqual([]);
      }).pipe(Effect.scoped),
  );
});
