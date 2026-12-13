/** Chat over the same socket and projections as the TUI, on a synthetic pi session. */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { ChatEvent, PageRequest } from "../src/chat/operations.ts";
import {
  conversationRows,
  emptyConversation,
  previousPage,
  receive,
} from "../src/chat/conversation.ts";
import { turnActivity } from "../src/chat/activity.ts";
import type { NativeHistoryReader } from "../src/harness/history.ts";
import { tool } from "../src/harness/historyPage.ts";
import { hiddenAgentMessage } from "../src/codex/agentMessage.ts";
import { piTurn, startedBatch } from "./createFixture.ts";
import { makeWorld } from "./world.ts";

const setup = (history: NativeHistoryReader = () => Effect.succeed({ items: [] })) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      projects: { alpha: '[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n' },
      definitions: (builtIn) => builtIn.map((d) => ({ ...d, history })),
    });
    const { thread } = yield* world.verbs.human.create({ where: { project: "alpha" } });
    yield* world.drain();
    const follow = (page?: PageRequest) =>
      world.subscribe("thread.chat", {
        threadId: thread.id,
        ...(page ? { page } : {}),
      });
    const open = Effect.gen(function* () {
      const events = yield* Queue.unbounded<ChatEvent>();
      yield* follow().pipe(
        Stream.runForEach((e) => Queue.offer(events, e)),
        Effect.forkScoped,
      );
      return Queue.take(events);
    });
    return { ...world, thread, follow, open };
  });

describe("Chat on a Thread", () => {
  it.effect(
    "follows a batch Reply from the first child when the last child finishes, and an unaddressed Inbox read",
    () =>
      Effect.gen(function* () {
        const world = yield* setup();
        const batch = startedBatch(
          yield* world.verbs.human.create({
            where: { project: "alpha" },
            targets: [{ task: "First task." }, { task: "Last task." }],
          }),
        );
        yield* world.drain();
        const [first, last] = yield* Effect.forEach(batch.children, (child) =>
          world.processOf(world.pi, child.thread.id),
        );
        yield* piTurn(first!, "First result.");
        yield* world.drain();
        const events = yield* Queue.unbounded<ChatEvent>();
        yield* world.subscribe("thread.chat", { threadId: first!.spec.threadId }).pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const next = Queue.take(events);
        expect((yield* next).type).toBe("recorded");
        expect((yield* next).type).toBe("live");
        expect((yield* next).type).toBe("native");
        yield* piTurn(last!, "Last result.");
        yield* world.drain();
        const reply = yield* next;
        expect(reply.type).toBe("recorded");
        const item = reply.items.find((row) => row.kind === "reply");
        expect(item?.text).toContain("Last result.");
        expect(item?.unread).toBe("batch:" + batch.batchId);
        expect(item).not.toHaveProperty("finalId");
        yield* next;
        yield* next;
        yield* world.dispatch("human.inbox.read", { messageIds: [item!.unread!] });
        yield* world.drain();
        const read = yield* next;
        expect(read.type).toBe("recorded");
        const changed = read.items.find((row) => row.id === item!.id);
        expect(changed).toBeDefined();
        expect(changed).not.toHaveProperty("unread");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps one implicit Reply and its receipt across the final, live activity and native history on different pages",
    () =>
      Effect.gen(function* () {
        const text = "All checks passed.";
        const at = yield* Clock.currentTimeMillis;
        const world = yield* setup(() =>
          Effect.succeed({ items: [{ id: "saved", kind: "assistant", text, at }] }),
        );
        const { thread, requestId } = yield* world.verbs.human.create({
          where: { project: "alpha" },
          task: "Run checks.",
        });
        yield* world.drain();
        const proc = yield* world.processOf(world.pi, thread.id);
        yield* proc.startTurn;
        yield* proc.handled;
        yield* world.drain();
        const link = yield* world.linkOf(proc);
        // Fill the first page with outgoing correspondence, splitting the
        // Reply from its turn. A separate Message with identical prose stays.
        for (let i = 0; i < 39; i++)
          yield* link.send({ to: "human", body: i ? "Note " + i : text });
        yield* proc.activity({ kind: "text", nativeId: "saved", text });
        yield* proc.endTurn("completed", text);
        yield* proc.handled;
        yield* world.drain();
        const open = world.subscribe("thread.chat", { threadId: thread.id }).pipe(
          Stream.takeUntil((event) => event.type === "native"),
          Stream.runCollect,
        );
        const snapshot = yield* open;
        let view = emptyConversation;
        for (const event of snapshot) view = receive(view, event);
        expect(view.recorded!.items.every((entry) => entry.kind === "reply")).toBe(true);
        const messageId = "reply:" + requestId;
        const id = "reply:" + messageId;
        const displayed = () => conversationRows(view).filter((entry) => entry.text.includes(text));
        expect(displayed()).toMatchObject([
          { kind: "reply", text },
          { id, text, unread: messageId },
        ]);
        const page = previousPage(view)!;
        const earlier = yield* world
          .subscribe("thread.chat", { threadId: thread.id, page })
          .pipe(Stream.runCollect);
        for (const event of earlier) view = receive(view, event, page);
        const turn = view.recorded!.items.find((entry) => entry.kind === "assistant")!;
        const aliases = [turn.id, view.native!.items[0]!.id, view.live!.items[0]!.id];
        expect(displayed()).toMatchObject([
          { kind: "reply", text },
          { id, text, unread: messageId, aliases: expect.arrayContaining(aliases) },
        ]);
        yield* world.dispatch("human.inbox.read", { messageIds: [messageId] });
        yield* world.drain();
        for (const event of yield* open) view = receive(view, event);
        expect(displayed()).toHaveLength(2);
        expect(displayed()[0]?.unread).toBeDefined();
        expect(displayed()[1]?.id).toBe(id);
        expect(displayed()[1]?.unread).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it("only accepts known Codex display versions", () => {
    for (const version of [undefined, null, 0, 2, "1"]) {
      expect(
        hiddenAgentMessage({
          moderation: {
            moderated: false,
            display: { mode: "show", version, trustedContacts: "skip" },
          },
        }),
      ).toBe(true);
    }
    const show = { mode: "show", version: 1, trustedContacts: "skip" };
    for (const display of [
      { mode: "show", version: 1 },
      { ...show, trustedContacts: true },
      { ...show, annotation: "?" },
      { ...show, annotation: { kind: "wellbeingHelpline", subject: "unknown" } },
    ])
      expect(hiddenAgentMessage({ moderation: { moderated: false, display } })).toBe(true);
    for (const display of [
      show,
      {
        ...show,
        trustedContacts: "check",
        annotation: { kind: "wellbeingHelpline", subject: "answer" },
      },
    ])
      expect(hiddenAgentMessage({ moderation: { moderated: false, display } })).toBe(false);
    expect(hiddenAgentMessage({ moderation: { display: show } })).toBe(true);
    expect(hiddenAgentMessage({ moderation: "malformed" })).toBe(true);
    expect(hiddenAgentMessage({ moderation: { moderated: false, display: null } })).toBe(false);
    expect(hiddenAgentMessage({})).toBe(false);
  });

  it.effect("opens an idle Thread without starting or taking over a harness", () =>
    Effect.gen(function* () {
      const world = yield* setup();
      const event = yield* world.open;
      expect(yield* event).toMatchObject({ type: "recorded", items: [] });
      expect(yield* event).toMatchObject({ type: "live", items: [] });
      expect(yield* event).toMatchObject({ type: "native", items: [] });
      yield* world.drain();
      expect(world.pi.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "delivers recorded history and the retained turn before a cold native page, then catches up without a new token",
    () =>
      Effect.gen(function* () {
        const cold = yield* Deferred.make<void>();
        const world = yield* setup(() =>
          Deferred.await(cold).pipe(
            Effect.as({
              items: [{ kind: "user", text: "Typed while attached", id: "attached", at: 1 }],
            }),
          ),
        );
        const proc = yield* world.wake(world.pi, world.thread.id, "Review this.");
        yield* proc.startTurn;
        yield* proc.delta("segment", "First ");
        yield* proc.handled;
        yield* world.drain();
        const event = yield* world.open;
        expect(yield* event).toMatchObject({
          type: "recorded",
          items: [{ kind: "message", text: "Review this.", author: "human" }],
        });
        expect(yield* event).toMatchObject({
          type: "live",
          items: [{ text: "First ", status: "streaming" }],
        });
        yield* proc.delta("segment", "draft");
        yield* proc.activity({
          kind: "tool-started",
          tool: "read",
          toolId: "call",
          summary: "private input",
        });
        yield* proc.handled;
        yield* world.drain();
        yield* Deferred.succeed(cold, undefined);
        expect(yield* event).toMatchObject({
          type: "native",
          items: [{ text: "Typed while attached" }],
        });
        const more = yield* event;
        expect(more).toMatchObject({
          type: "live",
          items: [{ text: "First draft" }, { text: "read", status: "running" }],
        });
        expect(JSON.stringify(more)).not.toContain("private input");
        yield* proc.activity({ kind: "tool-ended", tool: "read", toolId: "call", isError: false });
        yield* proc.activity({ kind: "text", text: "Done", textId: "segment" });
        yield* proc.endTurn("completed", "Done");
        yield* proc.handled;
        yield* world.drain();
        const reopen = yield* world.open;
        expect(yield* reopen).toMatchObject({
          type: "recorded",
          items: [{ text: "Review this." }, { text: "Done" }],
        });
        expect(yield* reopen).toMatchObject({
          type: "live",
          items: [{ text: "Done" }, { text: "read", status: "done" }],
        });
        expect(world.pi.processes).toHaveLength(1);
        expect(proc.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "pages through same-millisecond Messages, replies and a final without acknowledging any or replaying the seam",
    () =>
      Effect.gen(function* () {
        const world = yield* setup((_spec, before) =>
          Effect.succeed(
            before
              ? { items: [{ id: "old", kind: "notice", text: "Context compacted", at: 0 }] }
              : { items: [], before: "opaque" },
          ),
        );
        const proc = yield* world.wake(world.pi, world.thread.id);
        yield* proc.startTurn;
        yield* proc.handled;
        yield* world.drain();
        const link = yield* world.linkOf(proc);
        for (let index = 0; index < 41; index++) {
          yield* link.send({ to: "human", body: "Note " + index });
        }
        yield* proc.endTurn("completed", "Result.");
        yield* proc.handled;
        yield* world.drain();
        const next = yield* world.open;
        const latest = yield* next;
        if (latest.type !== "recorded" || !latest.before) throw new Error("missing recorded page");
        expect(latest.items).toHaveLength(40);
        expect(latest.items[0]?.text).toBe("Note 1");
        expect(latest.items.every((i) => i.unread)).toBe(true);
        yield* next;
        const native = yield* next;
        if (native.type !== "native" || !native.before) throw new Error("missing native page");
        const earlier = { session: latest.session, recorded: latest.before, native: native.before };
        const page = yield* world.follow(earlier).pipe(Stream.runCollect);
        expect(page).toMatchObject([
          {
            type: "recorded",
            items: [{ text: "Start." }, { text: "Result." }, { text: "Note 0" }],
          },
          { type: "native", items: [{ text: "Context compacted" }] },
        ]);
        expect(yield* yield* world.open).toEqual(latest);
        const stale = yield* world
          .follow({ ...earlier, session: "different" })
          .pipe(Stream.runCollect, Effect.flip);
        expect(stale.message).toContain("session changed");
      }).pipe(Effect.scoped),
  );
});

describe("volatile activity", () => {
  it("matches pi provider ids without copying long or unsafe ones onto the wire", () => {
    const chat = turnActivity("pi", "session", "epoch");
    for (const toolId of ["call_abc|fc_def", "a".repeat(2_000_000)]) {
      const saved = tool("read", toolId);
      expect(saved.toolId).toBeDefined();
      expect(saved.toolId).not.toBe(toolId);
      chat.update(
        {
          type: "activity",
          activity: { kind: "tool-started", tool: "read", toolId, summary: "private" },
        },
        0,
      );
      chat.update(
        {
          type: "activity",
          activity: { kind: "tool-ended", tool: "read", toolId, isError: false },
        },
        1,
      );
      expect(chat.snapshot().items.at(-1)).toMatchObject({ ...saved, status: "done" });
    }
    const nativeId = "an unsafe id".repeat(10000);
    chat.update({ type: "text-delta", textId: "local", text: "Draft" }, 2);
    chat.update(
      { type: "activity", activity: { kind: "text", textId: "local", nativeId, text: "Nice" } },
      3,
    );
    expect(chat.snapshot().items).toHaveLength(3);
    expect(JSON.stringify(chat.snapshot()).length).toBeLessThan(1024);
  });
  it("retracts hidden text, pairs parallel tools and bounds the projection", () => {
    const chat = turnActivity("codex", "session", "epoch");
    chat.update({ type: "text-delta", textId: "one", text: "private" }, 0);
    chat.update(
      { type: "activity", activity: { kind: "text", textId: "one", text: "", hidden: true } },
      1,
    );
    chat.update({ type: "text-delta", textId: "one", text: "private late delta" }, 2);
    for (const toolId of ["first", "second"])
      chat.update(
        {
          type: "activity",
          activity: { kind: "tool-started", tool: "read", toolId, summary: "private" },
        },
        2,
      );
    chat.update(
      {
        type: "activity",
        activity: { kind: "tool-ended", tool: "read", toolId: "first", isError: true },
      },
      3,
    );
    expect(chat.snapshot().items).toMatchObject([
      { kind: "notice" },
      { status: "failed" },
      { status: "running" },
    ]);
    expect(JSON.stringify(chat.snapshot())).not.toContain("private");
    for (let i = 0; i < 200; i++)
      chat.update({ type: "activity", activity: { kind: "text", text: "👋".repeat(400) } }, i);
    const tail = chat.snapshot();
    expect(tail.clipped).toBe(true);
    expect(tail.items.length).toBeLessThanOrEqual(64);
    expect(tail.items.map((i) => i.text).join("").length).toBeLessThanOrEqual(32768);
    chat.update({ type: "session-changed", sessionRef: "other" }, 300);
    expect(chat.snapshot().session).not.toBe(tail.session);
    expect(chat.snapshot().items).toEqual([]);
  });
});
