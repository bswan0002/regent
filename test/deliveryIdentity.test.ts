/**
 * A delivery keeps one identity whatever its harness makes of the text (#900). What its author
 * selected reaches the Driver beside the text. What the harness then shows is kept apart from the
 * delivery's state, pairs the Message with its entry in Chat, and never sends a Message again.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  conversationRows,
  emptyConversation,
  receive,
  type Conversation,
} from "../src/chat/conversation.ts";
import { type ChatEntry, ThreadChat } from "../src/chat/operations.ts";
import type { NativeHistoryItem } from "../src/harness/history.ts";
import { MessageSend, type PeekEvent } from "../src/headless/operations.ts";
import { makeWorld } from "./world.ts";

const PROJECT = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n`;
const REVIEW = { kind: "skill" as const, target: "review", start: 0, end: 7 };

const setup = Effect.gen(function* () {
  /** The harness's own history of the Thread, as the test plays it. */
  const saved: Array<NativeHistoryItem> = [];
  const world = yield* makeWorld({
    projects: { alpha: PROJECT },
    drivers: ({ pi }) => ({ pi: pi.driver }),
    definitions: (builtIn) =>
      builtIn.map((definition) => ({
        ...definition,
        history: () => Effect.succeed({ items: [...saved] }),
      })),
  });
  const { thread } = yield* world.verbs.human.create({ where: { project: "alpha" } });
  const ask = (body: string, mentions = [REVIEW]) =>
    world.client.dispatch(MessageSend, { body, mentions }, { threadId: thread.id });
  /** Chat as a client that opens it now shows it, once its saved history has come. */
  const chat = world.client.subscribe(ThreadChat, { threadId: thread.id }).pipe(
    Stream.takeUntil((event) => event.type === "native"),
    Stream.runFold(
      (): Conversation => emptyConversation,
      (view, event) => receive(view, event),
    ),
    Effect.map((view) => conversationRows(view).map(({ kind, text }) => [kind, text])),
  );
  return { ...world, fake: world.pi, thread, ask, saved, chat };
});

describe("a delivery's identity", () => {
  it.effect("hands the Driver the skill a Message opens with, beside its text", () =>
    Effect.gen(function* () {
      const { fake, ask, drain } = yield* setup;
      yield* ask("@review the diff");
      yield* drain();
      expect(fake.latest.inputs).toEqual([
        expect.objectContaining({
          text: expect.stringMatching(/^`review` the diff\n\n\[regent: `review` above is a skill/),
          skill: { name: "review", args: "the diff" },
        }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a skill named in passing, or only typed, as text", () =>
    Effect.gen(function* () {
      const { fake, ask, drain } = yield* setup;
      yield* ask("Use @review here", [{ ...REVIEW, start: 4, end: 11 }]);
      yield* drain();
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn("completed", "Done.");
      yield* fake.latest.handled;
      yield* drain();
      yield* ask("@review the diff", []);
      yield* drain();
      expect(fake.latest.inputs.map(({ text, skill }) => [text, skill])).toEqual([
        [
          expect.stringMatching(/^Use `review` here\n\n\[regent: `review` above is a skill/),
          undefined,
        ],
        ["@review the diff", undefined],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "hands the Driver every selected skill, with its whole prompt to write its own way",
    () =>
      Effect.gen(function* () {
        const { fake, ask, drain } = yield* setup;
        yield* ask("Work.", []);
        yield* drain();
        yield* fake.latest.startTurn;
        yield* fake.latest.handled;
        yield* ask("@review the diff");
        yield* ask("Then @tdd and @review, not @land", [
          { ...REVIEW, target: "tdd", start: 5, end: 9 },
          { ...REVIEW, start: 14, end: 21 },
        ]);
        yield* fake.latest.endTurn("completed", "Done.");
        yield* fake.latest.handled;
        yield* drain();
        const [first, both] = fake.latest.inputs;
        expect(first).not.toHaveProperty("skills");
        // Two Messages in one prompt have no one skill to open with.
        expect(both).not.toHaveProperty("skill");
        expect(both!.skills?.selected).toEqual([{ name: "review" }, { name: "tdd" }]);
        const written = both!.skills!.write({ name: (name) => `$${name}`, note: "none" });
        expect(written).toBe(
          "2 Messages arrived while you were working. Read them all before you answer.\n\n" +
            "[1] From the human:\n$review the diff\n\n" +
            "[2] From the human:\nThen $tdd and $review, not @land",
        );
        expect(both!.skills!.write({})).toBe(both!.text);
      }).pipe(Effect.scoped),
  );

  it.effect("says a skill loaded only when the harness shows it, even after the turn", () =>
    Effect.gen(function* () {
      const { fake, thread, ask, regent, drain } = yield* setup;
      const seen: Array<PeekEvent> = [];
      const open = yield* Queue.unbounded<void>();
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => {
          seen.push(event);
          return Queue.offer(open, undefined);
        }),
        Effect.forkScoped,
      );
      yield* Queue.take(open);
      yield* ask("@review the diff");
      yield* drain();
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.endTurn("completed", "Reviewed.");
      yield* process.handled;
      yield* drain();

      // Accepted, read and done with nothing said of the skill: nothing is sent again.
      expect(yield* regent.messages(thread.id)).toEqual([
        ["@review the diff", "woke", "delivered"],
      ]);
      expect(fake.prompts).toHaveLength(1);
      expect(yield* regent.attention()).toEqual([]);

      const { deliveryId } = process.inputs[0]!;
      yield* process.showInput({ deliveryId, inputId: "pi:1", skillLoaded: "review" });
      yield* process.showInput({ deliveryId: "delivery:unknown", skillLoaded: "review" });
      yield* process.handled;
      yield* drain();
      while (seen.at(-1)?.type !== "skill-loaded") yield* Queue.take(open);
      expect(seen.filter((event) => event.type === "skill-loaded")).toEqual([
        expect.objectContaining({ deliveryId, skill: "review" }),
      ]);
      expect(fake.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a skill again only as ADR-0017 sends any Message, marked as a repeat", () =>
    Effect.gen(function* () {
      const { fake, thread, ask, regent, settleWith, drain, verbs: world } = yield* setup;
      settleWith(() => "unknown");
      fake.failNextWrites(1, "after-send");
      yield* ask("@review the diff");
      yield* drain({ advance: true });
      // Its evidence is unknown, and so is the skill's: it waits, as any Message does.
      expect(fake.processes.flatMap((process) => process.inputs)).toHaveLength(1);

      yield* world.human.send({ to: { ref: thread.id }, body: "And this." });
      yield* drain();
      expect(fake.latest.inputs).toEqual([
        expect.objectContaining({ text: expect.stringContaining("it may be a repeat") }),
      ]);
      // Two Messages in one prompt open with no one skill.
      expect(fake.latest.inputs[0]).not.toHaveProperty("skill");
      expect((yield* regent.messages(thread.id))[0]?.[0]).toBe("@review the diff");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the id that recovery found for a prompt its process died with", () =>
    Effect.gen(function* () {
      const { fake, thread, ask, saved, chat, settleWith, regent, drain } = yield* setup;
      settleWith(() => ({ verdict: "read", inputId: "pi:60" }));
      fake.failNextWrites(1, "after-send");
      yield* ask("@review the diff");
      yield* drain({ advance: true });
      saved.push({
        id: "a",
        at: 60_000,
        kind: "user",
        text: "/skill:review the diff",
        inputId: "pi:60",
      });
      expect((yield* regent.messages(thread.id))[0]).toEqual([
        "@review the diff",
        "woke",
        "delivered",
      ]);
      expect((yield* chat).filter(([, text]) => String(text).includes("review"))).toEqual([
        ["message", "@review the diff"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows a Message once beside the entry its harness made of it, however late", () =>
    Effect.gen(function* () {
      const { fake, ask, saved, chat, drain } = yield* setup;
      yield* ask("@review the diff");
      yield* drain();
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.handled;
      yield* drain();
      const typed = { kind: "user" as const, text: "/skill:review the diff" };
      saved.push({ id: "a", at: 60_000, ...typed, inputId: "pi:60" });
      saved.push({ id: "b", at: 60_001, ...typed, inputId: "pi:61" });
      // Before the Driver names it, nothing proves which entry it is.
      expect(yield* chat).toHaveLength(3);
      yield* process.showInput({ deliveryId: process.inputs[0]!.deliveryId, inputId: "pi:60" });
      yield* process.handled;
      yield* drain();
      // The other was typed into the harness, and stays.
      expect(yield* chat).toEqual([
        ["message", "@review the diff"],
        ["user", "/skill:review the diff"],
      ]);
    }).pipe(Effect.scoped),
  );
});

/** A Chat's rows from a recorded page and a native one. */
const rows = (items: ReadonlyArray<ChatEntry>, native: ReadonlyArray<ChatEntry>) =>
  conversationRows(
    receive(
      receive(emptyConversation, {
        type: "recorded",
        session: "s",
        previousSession: false,
        items,
      }),
      { type: "native", session: "s", items: native },
    ),
  );
const message = (id: string, at: number, rest: Partial<ChatEntry> = {}): ChatEntry => ({
  id,
  at,
  kind: "message",
  author: "human",
  text: "Again.",
  status: "delivered",
  deliveredAt: at,
  ...rest,
});
const native = (id: string, at: number, rest: Partial<ChatEntry> = {}): ChatEntry => ({
  id,
  at,
  kind: "user",
  text: "Again.",
  ...rest,
});
const pairs = (shown: ReturnType<typeof rows>) => shown.map((row) => [row.id, row.aliases]);

describe("Chat's pairing of Messages with native prompts", () => {
  it("pairs repeated text by id, each with its own entry and status", () => {
    const shown = rows(
      [
        message("m1", 1, { inputId: "pi:2", status: "delivered · possible repeat" }),
        message("m2", 2, { inputId: "pi:1" }),
      ],
      [native("n1", 1, { inputId: "pi:1" }), native("n2", 2, { inputId: "pi:2" })],
    );
    expect(pairs(shown)).toEqual([
      ["m1", ["n2"]],
      ["m2", ["n1"]],
    ]);
    expect(shown[0]?.status).toBe("delivered · possible repeat");
  });

  it("never pairs two prompts whose ids differ, however alike", () => {
    expect(
      pairs(rows([message("m", 1, { inputId: "pi:1" })], [native("n", 2, { inputId: "pi:2" })])),
    ).toEqual([
      ["m", undefined],
      ["n", undefined],
    ]);
  });

  it("leaves two entries with one id apart from the Message", () => {
    expect(
      rows(
        [message("m", 1, { inputId: "pi:1" })],
        [native("n1", 1, { inputId: "pi:1" }), native("n2", 2, { inputId: "pi:1" })],
      ),
    ).toHaveLength(3);
  });

  it("leaves Messages without ids apart from entries that do not tell them apart", () => {
    const apart = (messages: number, entries: number) =>
      rows(
        Array.from({ length: messages }, (_, i) => message(`m${i}`, 1)),
        Array.from({ length: entries }, (_, i) => native(`n${i}`, 1)),
      ).length;
    expect(apart(2, 1)).toBe(3);
    expect(apart(1, 2)).toBe(3);
    expect(apart(2, 2)).toBe(2);
  });

  it("pairs a Message recorded before ids by its text and time, as before", () => {
    expect(
      pairs(
        rows(
          [message("new", 1, { inputId: "pi:1" }), message("old", 2)],
          [native("n1", 2, { inputId: "pi:1" }), native("n2", 2, { inputId: "pi:2" })],
        ),
      ),
    ).toEqual([
      ["new", ["n1"]],
      ["old", ["n2"]],
    ]);
  });
});
