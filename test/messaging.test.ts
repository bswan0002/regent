/**
 * Agent-to-agent messaging and Attention items (ticket #6), driven over the Daemon socket as
 * the CLI and the Adapters drive it. The Adapters' shared `AgentLink` plays each agent's tool
 * calls; fake Drivers stand in for the Harnesses, and a fake notifier records new Attention items.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import { BUILD_VERSION, PROTOCOL_VERSION } from "../src/protocol.ts";
import { setupMessaging } from "./messagingFixture.ts";
import { eventually, waitFor } from "./probe.ts";

describe("agent-to-agent messaging", () => {
  it.effect("two Headless Threads exchange Messages by name, and each Wakes the other", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "b" })).thread;

      const processA = yield* wake(a.id);
      const linkA = yield* linkOf(processA);
      const sent = yield* linkA.send({ to: "b", body: "Can you review my diff?" });
      expect(sent).toEqual({
        isError: false,
        text: expect.stringMatching(/^Delivered: b was idle and woke to read your Message/),
      });

      // b had no process: the Message Woke it, with a sender envelope.
      yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === b.id));
      const processB = fake.processes.find((p) => p.spec.threadId === b.id)!;
      yield* waitFor(() => processB.prompts.length === 1);
      expect(processB.prompts[0]).toBe(
        '[regent: Thread "a" in Project "alpha" sent this Message, not the human. Answer it with regent_send to "a".]\n\nCan you review my diff?',
      );

      // a finishes its turn and goes idle; b's answer Wakes it.
      yield* processA.startTurn;
      yield* processA.endTurn("completed", "Asked b.");
      yield* processA.handled;
      const linkB = yield* linkOf(processB);
      yield* processB.startTurn;
      const answered = yield* linkB.send({ to: "a", body: "Looks good." });
      expect(answered.text).toMatch(/^Delivered: a was idle and woke/);
      yield* waitFor(() => processA.prompts.length === 2);
      expect(processA.prompts[1]).toContain('Thread "b" in Project "alpha"');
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
      const { regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "b" })).thread;
      const processA = yield* wake(a.id);
      const processB = yield* wake(b.id);
      yield* processB.startTurn;
      yield* eventually(regent.show(b.id), (detail) => detail.turnState === "working");
      const sent = yield* (yield* linkOf(processA)).send({ to: "b", body: "When you are done." });
      expect(sent.text).toMatch(/^Queued: b is mid-turn/);
    }).pipe(Effect.scoped),
  );

  it.effect("Messages delivered together each name their sender, agent or ben", () =>
    Effect.gen(function* () {
      const { regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "b" })).thread;
      const processA = yield* wake(a.id);
      const processB = yield* wake(b.id);
      yield* processB.startTurn;
      yield* eventually(regent.show(b.id), (detail) => detail.turnState === "working");
      yield* (yield* linkOf(processA)).send({ to: "b", body: "From a." });
      yield* verbs.ben.send({ to: { ref: b.id }, body: "From Ben." });
      yield* processB.endTurn("completed");
      yield* waitFor(() => processB.prompts.length === 2);
      expect(processB.prompts[1]).toBe(
        [
          "2 Messages arrived while you were working. Read them all before you answer.",
          '[1] From Thread "a" in Project "alpha" (an agent, not the human; answer with regent_send to "a"):\nFrom a.',
          "[2] From the human:\nFrom Ben.",
        ].join("\n\n"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("addresses another Project's Thread as project/name, and fails an unknown name", () =>
    Effect.gen(function* () {
      const { fake, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const far = (yield* verbs.ben.create({ where: { project: "beta" }, name: "far" })).thread;
      const link = yield* linkOf(yield* wake(a.id));

      const unknown = yield* link.send({ to: "fra", body: "hi" });
      expect(unknown).toEqual({
        isError: true,
        text: expect.stringContaining('No live Thread named "fra" in Project "alpha"'),
      });
      const sent = yield* link.send({ to: "beta/far", body: "hi" });
      expect(sent.text).toMatch(/^Delivered: beta\/far was idle/);
      yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === far.id));
      const processFar = fake.processes.find((p) => p.spec.threadId === far.id)!;
      yield* waitFor(() => processFar.prompts.length === 1);
      expect(processFar.prompts[0]).toContain('regent_send to "alpha/a"');
    }).pipe(Effect.scoped),
  );

  it.effect("a retried send with the same client request id sends once", () =>
    Effect.gen(function* () {
      const { regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "b" })).thread;
      const link = yield* linkOf(yield* wake(a.id));
      yield* link.send({ to: "b", body: "once", client_request_id: "req-1" });
      yield* link.send({ to: "b", body: "once", client_request_id: "req-1" });
      const shown = yield* regent.show(b.id);
      expect(shown.recentMessages.filter((m) => m.body === "once")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a sender that cannot prove its Thread, and a Thread messaging itself", () =>
    Effect.gen(function* () {
      const { verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      yield* verbs.ben.create({ where: { project: "alpha" }, name: "b" });
      const processA = yield* wake(a.id);

      const forged = yield* linkOf(processA, { token: "0".repeat(64) });
      expect((yield* forged.send({ to: "b", body: "hi" })).text).toContain(
        "regent token does not belong to the process that holds the Thread's Lease",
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

  it.effect("regent_threads lists the Project's Threads with Mode and turn state, and ben", () =>
    Effect.gen(function* () {
      const { verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      yield* verbs.ben.create({ where: { project: "alpha" }, name: "b" });
      yield* verbs.ben.create({ where: { project: "beta" }, name: "elsewhere" });
      const listed = yield* (yield* linkOf(yield* wake(a.id))).threads;
      expect(listed.isError).toBe(false);
      expect(listed.text.split("\n")).toEqual([
        "Threads in Project alpha:",
        "- human: the human. Always reachable: a Message to human goes to the human's Inbox and notifies them.",
        expect.stringMatching(/^- a \(you\): pi, headless, working, \d+ waiting/),
        "- b: pi, headless, idle, 0 waiting in its Inbox; role general",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("regent_send before the Adapter knows its session", () => {
  it.effect("says so before it checks the Message, without reaching the Daemon", () =>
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
          text: "The Adapter does not know its Harness session yet.",
        });
      }
    }),
  );
});

describe("Messages to ben", () => {
  it.effect("are delivered to Ben's Inbox, never offline, and raise one Attention item each", () =>
    Effect.gen(function* () {
      const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const link = yield* linkOf(yield* wake(a.id));

      const sent = yield* link.send({ to: "ben", body: "I need a decision on the schema." });
      expect(sent).toEqual({
        isError: false,
        text: expect.stringMatching(/^Delivered to the human's Inbox/),
      });
      const notified = yield* notifier.next;
      expect(notified).toMatchObject({
        kind: "message-to-ben",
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
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const link = yield* linkOf(yield* wake(a.id));

      const toHuman = yield* link.send({ to: "human", body: "Sent to human." });
      const toBen = yield* link.send({ to: "ben", body: "Sent to ben." });
      for (const sent of [toHuman, toBen]) {
        expect(sent).toEqual({
          isError: false,
          text: expect.stringMatching(/^Delivered to the human's Inbox \(ben:/),
        });
      }
      const notified = [yield* notifier.next, yield* notifier.next];
      expect(notified).toEqual([
        expect.objectContaining({
          kind: "message-to-ben",
          thread: "alpha/a",
          summary: "alpha/a sent you a Message: Sent to human.",
        }),
        expect.objectContaining({
          kind: "message-to-ben",
          thread: "alpha/a",
          summary: "alpha/a sent you a Message: Sent to ben.",
        }),
      ]);
      expect(yield* regent.inbox()).toEqual([
        expect.objectContaining({ from: "alpha/a", body: "Sent to human." }),
        expect.objectContaining({ from: "alpha/a", body: "Sent to ben." }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("stay open while unread, even after Ben messages the Thread", () =>
    Effect.gen(function* () {
      const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const link = yield* linkOf(yield* wake(a.id));
      yield* link.send({ to: "ben", body: "Question one." });
      yield* link.send({ to: "ben", body: "Question two." });
      yield* notifier.next;
      yield* notifier.next;
      expect(yield* regent.attention()).toHaveLength(2);

      // Attention and the Inbox agree: both clear only when Ben reads the Messages.
      yield* verbs.ben.send({ to: { ref: a.id }, body: "Answers: yes and no." });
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
    "an Adapter on another protocol goes inert and raises one Attention item, which a matching Adapter resolves",
    () =>
      Effect.gen(function* () {
        const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
        const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
        const processA = yield* wake(a.id);

        const stale = yield* linkOf(processA, { protocol: PROTOCOL_VERSION - 1 });
        const state = yield* stale.handshake;
        expect(state).toMatchObject({ state: "inert" });
        const item = yield* notifier.next;
        expect(item).toMatchObject({ kind: "adapter-mismatch", thread: "alpha/a" });
        expect(item.summary).toContain(`protocol ${PROTOCOL_VERSION - 1}`);
        expect((yield* stale.send({ to: "ben", body: "hi" })).text).toMatch(
          /^regent's Adapter is inert in this session/,
        );

        // Another stale Adapter does not stack a second item.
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
    "an Adapter on another build but the same protocol works normally, and the Daemon logs it once",
    () =>
      Effect.gen(function* () {
        const lines: Array<string> = [];
        const logger = Logger.make(({ message }) => {
          lines.push((message as ReadonlyArray<unknown>).map(String).join(" "));
        });
        yield* Effect.gen(function* () {
          const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
          const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
          yield* verbs.ben.create({ where: { project: "alpha" }, name: "b" });
          const processA = yield* wake(a.id);

          // As after a `git pull` with the Daemon still running.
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
          lines.filter((line) => line.includes("a different regent build than the Daemon")),
        ).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("archiving the Thread resolves its Adapter's item", () =>
    Effect.gen(function* () {
      const { notifier, regent, verbs, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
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
      const { fake, notifier, regent, verbs } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      fake.failNextStarts(5);
      yield* verbs.ben.send({ to: { ref: a.id }, body: "This will fail." });
      // Backoff waits on the TestClock; move it until the item is raised.
      yield* waitFor(() => notifier.items.length === 1, { advance: "10 seconds" });
      expect(notifier.items[0]).toMatchObject({ kind: "headless-failure", thread: "alpha/a" });

      yield* verbs.ben.send({ to: { ref: a.id }, body: "This one works." });
      yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
      const items = yield* eventually(regent.attention(true), (all) => all[0]?.resolvedAt !== null);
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
  it.effect("a dialog the Driver cancelled raises an item, which Ben's next Message clears", () =>
    Effect.gen(function* () {
      const { notifier, regent, verbs, wake } = yield* setupMessaging;
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const processA = yield* wake(a.id);
      yield* processA.dialog("confirm", "Delete the branch?");
      expect(yield* notifier.next).toMatchObject({
        kind: "dialog-cancelled",
        summary: expect.stringContaining("a confirm dialog: Delete the branch?"),
      });
      yield* verbs.ben.send({ to: { ref: a.id }, body: "Yes, delete it." });
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
