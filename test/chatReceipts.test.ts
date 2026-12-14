/** A real Daemon socket and the Ink history hook, without a local read observer. */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { render } from "ink-testing-library";
import { createElement } from "react";
import {
  ChatReceipts,
  type ChatEntry,
  type ChatEvent,
  type Receipt,
} from "../src/chat/operations.ts";
import type { NativeHistoryItem } from "../src/harness/history.ts";
import { MessageSend } from "../src/headless/operations.ts";
import { type Conversation, conversationRows, toLatest } from "../src/chat/conversation.ts";
import { useHistory } from "../src/tui/chatHistory.ts";
import { makeChatSource, type ChatSource } from "../src/tui/chatSource.ts";
import { piTurn, setupCreate } from "./createFixture.ts";
import { connect } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { thread } from "./tuiSample.ts";
import { makeWorld } from "./world.ts";

const working = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: '[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n' },
  });
  const { id } = (yield* world.verbs.human.create({ where: { project: "alpha" } })).thread;
  const proc = yield* world.wake(world.pi, id);
  yield* proc.startTurn;
  yield* proc.handled;
  yield* world.drain();
  const source = makeChatSource({
    configDir: world.configDir,
    current: () => world.client,
    connect: connect(world.socketPath),
    speaker: { kind: "human" },
  });
  return { world, id, proc, source };
});

const mount = (source: ChatSource, id: string) =>
  Effect.gen(function* () {
    const target = { ...thread("worker"), id };
    let history: ReturnType<typeof useHistory>;
    const Reader = () => {
      history = useHistory(source, target);
      return null;
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => render(createElement(Reader))),
      (app) => Effect.sync(() => app.unmount()),
    );
    yield* waitOutsideDaemon(
      "Ink commits the first Chat history window",
      () => !!history?.view.native,
    );
    history!.reading.current = true;
    return () => history;
  });

describe("Receipts outside the current Chat tail", () => {
  it.effect("reflects a parent releasing a busy child's held Message without a child event", () =>
    Effect.gen(function* () {
      const { world, regent } = yield* setupCreate({ config: "wake_budget = 1\n" });
      const { thread: lead } = yield* world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      });
      const parent = yield* world.wake(world.pi, lead.id);
      const link = yield* world.linkOf(parent);
      yield* link.create({ task: "Work.", name: "kid" });
      yield* piTurn(parent, "Waiting.");
      const kid = yield* regent.show("kid");
      const proc = yield* world.processOf(world.pi, kid.id);
      yield* piTurn(proc, "Half.", "interrupted");
      expect((yield* link.send({ to: "kid", body: "Also this." })).text).toMatch(/^Held:/);
      yield* proc.startTurn;
      yield* proc.handled;
      yield* world.drain();
      const history = yield* mount(
        makeChatSource({
          configDir: world.configDir,
          current: () => world.client,
          connect: connect(world.socketPath),
          speaker: { kind: "human" },
        }),
        kid.id,
      );
      const status = () =>
        history().view.recorded?.items.find((row) => row.text === "Also this.")?.status;
      expect(status()).toBe("held");
      yield* world.verbs.human.send({ to: { ref: lead.id }, body: "Carry on." });
      yield* world.drain();
      expect((yield* regent.show(kid.id)).recentMessages[0]?.status).toBe("pending");
      yield* waitOutsideDaemon(
        "Ink renders the release committed on the parent",
        () => status() === "pending",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("bounds the socket lookup to the named Thread, without reading an Inbox item", () =>
    Effect.gen(function* () {
      const { world, id, proc, source } = yield* working;
      const link = yield* world.linkOf(proc);
      yield* link.send({ to: "human", body: "Keep unread" });
      yield* world.drain();
      const history = yield* mount(source, id);
      const [sent, reply] = history().view.recorded!.items;
      const keys = [
        { kind: "message", row: sent!.receiptRow! },
        { kind: "reply", row: reply!.receiptRow! },
      ] as const;
      const query = (threadId: string) => world.client.query(ChatReceipts, { threadId, keys });
      const received = yield* query(id);
      expect(received).toEqual([
        {
          row: sent!.receiptRow,
          status: "delivered",
          repeat: false,
          deliveredAt: expect.any(Number),
        },
      ]);
      expect(yield* query(id)).toEqual(received);
      yield* world.dispatch("human.inbox.read", { messageIds: [reply!.unread!] });
      yield* world.drain();
      expect(yield* query(id)).toEqual([...received, { row: reply!.receiptRow, read: true }]);
      const other = (yield* world.verbs.human.create({ where: { project: "alpha" } })).thread;
      expect(yield* query(other.id)).toEqual([]);
      const oversized = yield* world.client
        .query(ChatReceipts, {
          threadId: id,
          keys: Array.from({ length: 1025 }, () => keys[0]),
        })
        .pipe(Effect.flip);
      expect(oversized._tag).toBe("CallFailed");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "coalesces invalidations, rejects late responses and preserves a detached reading window",
    () =>
      Effect.gen(function* () {
        const session = "held";
        const row = {
          id: "message:p",
          receiptRow: 17,
          text: "queued",
          at: 1,
          kind: "message" as const,
          pendingDelivery: "wrapped" as const,
          status: "pending",
        };
        const held: PromiseWithResolvers<readonly Receipt[]>[] = [];
        let emit: (event: ChatEvent) => void;
        const tail = (at: number) =>
          emit({
            type: "recorded",
            previousSession: false,
            session,
            before: { at, source: 1, row: at },
            items: [{ id: "tail:" + at, at, kind: "assistant", text: "tail" }],
          });
        const history = yield* mount(
          {
            speaker: "human",
            settings: () => ({ open: "chat", click: "chat", hints: true }),
            prepare: () => {
              throw new Error("read-only visit");
            },
            follow: (_, send) => {
              emit = send;
              send({ type: "recorded", session, previousSession: false, items: [row] });
              send({ type: "native", session, items: [] });
              return {
                stop: () => {},
                page: () => Promise.resolve([]),
                receipts: (keys) => {
                  expect(keys).toEqual([{ kind: "message", row: row.receiptRow }]);
                  const request = Promise.withResolvers<readonly Receipt[]>();
                  held.push(request);
                  return request.promise;
                },
              };
            },
          },
          "thread-1",
        );
        expect(held).toHaveLength(0);
        tail(2);
        yield* waitOutsideDaemon(
          "Ink starts the out-of-window receipt check",
          () => held.length === 1,
        );
        expect(history().view.until).toBe(1);
        for (let i = 3; i <= 10; i++) tail(i);
        yield* waitOutsideDaemon(
          "Ink commits the newer tail",
          () => history().view.latest.recorded?.before?.at === 10,
        );
        expect(held).toHaveLength(1);
        held[0]!.resolve([
          { row: row.receiptRow, repeat: false, status: "failed", deliveredAt: null },
        ]);
        yield* waitOutsideDaemon("Ink starts the coalesced check", () => held.length === 2);
        expect(history().view.recorded?.items).toEqual([row]);
        held[1]!.resolve([
          { row: row.receiptRow, repeat: true, status: "delivered", deliveredAt: 10 },
        ]);
        yield* waitOutsideDaemon(
          "Ink applies the current receipt",
          () => history().view.recorded?.items[0]?.status === "delivered · possible repeat",
        );
        const view = history().view;
        expect(view.until).toBe(1);
        expect(view.recorded?.items[0]?.deliveredAt).toBeUndefined();
        expect(toLatest(view).recorded?.items[0]?.id).toBe("tail:10");
        expect(held).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["delivered", "failed"] as const)(
    "refreshes a %s Message behind the character limit without displacing the reading window",
    (status) =>
      Effect.gen(function* () {
        const { world, id, proc, source } = yield* working;
        const send = (letter: string) =>
          world.verbs.human.send({ to: { ref: id }, body: letter.repeat(32768) });
        yield* send("a");
        yield* world.drain();
        const history = yield* mount(source, id);
        const first = () => history().view.recorded?.items.find((row) => row.text.startsWith("a"));
        const tail = () => history().view.latest.recorded?.items;
        const anchor = first()!.id;
        expect(first()!.status).toBe("pending");
        for (const letter of ["b", "c"]) {
          yield* send(letter);
          yield* world.drain();
          yield* waitOutsideDaemon(
            "Ink renders the next queued Message",
            () => tail()?.at(-1)?.text.startsWith(letter) ?? false,
          );
        }
        expect(tail()?.some((row) => row.id === anchor)).toBe(false);
        expect(first()?.id).toBe(anchor);
        if (status === "failed") world.pi.failNextWrites(5, "before-send");
        yield* proc.endTurn();
        yield* proc.handled;
        yield* world.drain({ advance: status === "failed" });
        if (status === "delivered") {
          yield* proc.startTurn;
          yield* proc.handled;
          yield* world.drain();
        }
        yield* waitOutsideDaemon(
          "Ink renders the terminal delivery status in the refreshed tail",
          () => tail()?.some((r) => r.text.startsWith("c") && r.status === status) ?? false,
        );
        yield* waitOutsideDaemon(
          "Ink refreshes the queued Message retained above the tail",
          () => first()?.status === status,
          { timeoutMs: 2000 },
        );
        expect(first()?.id).toBe(anchor);
        expect(first()?.deliveredAt !== undefined).toBe(status === "delivered");
        expect(conversationRows(history().view).filter((r) => r.id === anchor)).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["live", "reconnect", "long client id"] as const)(
    "observes another client's read beyond 40 rows on %s",
    (mode) =>
      Effect.gen(function* () {
        const { world, id, proc, source } = yield* working;
        const link = yield* world.linkOf(proc);
        if (mode === "long client id")
          yield* link.send({ to: "human", body: "Long ID", client_request_id: "x".repeat(500) });
        for (let i = 0; i < 41; i++) yield* link.send({ to: "human", body: "Note " + i });
        yield* world.drain();
        let disconnected = false;
        const history = yield* mount(
          {
            ...source,
            follow: (threadId, emit, lost) => {
              disconnected = false;
              return source.follow(
                threadId,
                (event) => {
                  if (!disconnected) emit(event);
                },
                lost,
              );
            },
          },
          id,
        );
        expect(history().view.recorded?.items).toHaveLength(40);
        const first = () => history().view.recorded?.items.find((row) => row.text === "Note 0");
        const last = () =>
          history().view.latest.recorded?.items.find((row) => row.text === "Note 40");
        history().load();
        yield* waitOutsideDaemon(
          "Ink loads the older Inbox correspondence",
          () => !!first()?.unread,
        );
        const anchor = first()!.id;
        const messageIds = [first()!.unread!, last()!.unread!];
        if (mode === "long client id") {
          const long = history().view.recorded?.items.find((row) => row.text === "Long ID");
          expect(long!.id.length).toBeGreaterThan(512);
          messageIds.push(long!.unread!);
        }
        disconnected = mode === "reconnect";
        yield* world.dispatch("human.inbox.read", { messageIds });
        yield* world.drain();
        if (disconnected) history().reconnect();
        yield* waitOutsideDaemon(
          "Ink renders the external receipt in the refreshed tail",
          () => !!last() && !last()?.unread,
        );
        yield* waitOutsideDaemon(
          "Ink updates the external receipt above the 40-row tail",
          () => !!first() && !first()?.unread,
          { timeoutMs: 2000 },
        );
        expect(first()?.id).toBe(anchor);
        expect(history().view.recorded?.items.filter((row) => row.unread)).toHaveLength(39);
      }).pipe(Effect.scoped),
  );
});

describe("An input id that comes after the Message reads delivered", () => {
  const shown = (view: Conversation) =>
    conversationRows(view)
      .filter(({ kind }) => kind === "message" || kind === "user")
      .map(({ id, text, status, aliases }) => ({ id, text: text.slice(0, 40), status, aliases }));

  it.effect("folds the echo into its Message above the tail, as a fresh visit shows it", () =>
    Effect.gen(function* () {
      const saved: Array<NativeHistoryItem> = [];
      const world = yield* makeWorld({
        projects: { alpha: '[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n' },
        drivers: ({ pi }) => ({ pi: pi.driver }),
        definitions: (builtIn) =>
          builtIn.map((definition) => ({
            ...definition,
            history: () => Effect.succeed({ items: [...saved] }),
          })),
      });
      const { id } = (yield* world.verbs.human.create({ where: { project: "alpha" } })).thread;
      const mentions = [{ kind: "skill" as const, target: "review", start: 0, end: 7 }];
      yield* world.client.dispatch(
        MessageSend,
        { body: "@review the diff", mentions },
        { threadId: id },
      );
      yield* world.drain();
      const proc = world.pi.latest;
      yield* proc.startTurn;
      yield* proc.handled;
      yield* world.drain();
      const typed = { kind: "user" as const, text: "/skill:review the diff" };
      saved.push({ id: "a", at: 60_000, ...typed, inputId: "pi:60" });
      saved.push({ id: "b", at: 60_001, ...typed, inputId: "pi:61" });
      const source = makeChatSource({
        configDir: world.configDir,
        current: () => world.client,
        connect: connect(world.socketPath),
        speaker: { kind: "human" },
      });
      const history = yield* mount(source, id);
      for (const letter of ["b", "c", "d"]) {
        yield* world.verbs.human.send({ to: { ref: id }, body: letter.repeat(32768) });
        yield* world.drain();
      }
      const tail = () => history().view.latest.recorded?.items;
      yield* waitOutsideDaemon(
        "Ink renders the Messages that push the first out of the tail",
        () => tail()?.at(-1)?.text.startsWith("d") ?? false,
      );
      expect(tail()?.some((row) => row.text === "@review the diff")).toBe(false);
      const texts = () => shown(history().view).map(({ text }) => text);
      const echoes = () => texts().filter((text) => text === typed.text).length;
      yield* waitOutsideDaemon("Ink shows both saved prompts", () => echoes() === 2);
      expect(texts()[0]).toBe("@review the diff");

      yield* proc.showInput({ deliveryId: proc.inputs[0]!.deliveryId, inputId: "pi:60" });
      yield* proc.handled;
      yield* world.drain();
      yield* waitOutsideDaemon("Ink folds the echo into its Message", () => echoes() === 1, {
        timeoutMs: 2000,
      });
      // Nothing was sent again, and the prompt that was typed into pi stays.
      expect(proc.inputs).toHaveLength(1);
      const live = shown(history().view);
      expect(live.find(({ text }) => text === "@review the diff")).toMatchObject({
        status: "delivered",
        aliases: [expect.any(String)],
      });
      const replay = yield* mount(source, id);
      replay().load();
      yield* waitOutsideDaemon(
        "Ink loads the first Message on a fresh visit",
        () => shown(replay().view).length === live.length,
      );
      expect(shown(replay().view)).toEqual(live);
    }).pipe(Effect.scoped),
  );

  /** A visit whose server, and so every receipt, is the test's to play. */
  const played = (...native: readonly ChatEntry[]) =>
    Effect.gen(function* () {
      const session = "late";
      const asked: PromiseWithResolvers<readonly Receipt[]>[] = [];
      let emit!: (event: ChatEvent) => void;
      const history = yield* mount(
        {
          speaker: "human",
          settings: () => ({ open: "chat", click: "chat", hints: true }),
          prepare: () => {
            throw new Error("read-only visit");
          },
          follow: (_, send) => {
            emit = send;
            send({
              type: "recorded",
              session,
              previousSession: false,
              items: [
                {
                  id: "message:m",
                  receiptRow: 17,
                  at: 1,
                  kind: "message",
                  text: "@review the diff",
                  status: "delivered",
                  deliveredAt: 1,
                },
                { id: "overlap", at: 1, kind: "assistant", text: "Earlier." },
              ],
            });
            send({ type: "native", session, items: [...native] });
            return {
              stop: () => {},
              page: () => Promise.resolve([]),
              receipts: (keys) => {
                expect(keys).toEqual([{ kind: "message", row: 17 }]);
                const answer = Promise.withResolvers<readonly Receipt[]>();
                asked.push(answer);
                return answer.promise;
              },
            };
          },
        },
        "thread-1",
      );
      const tail = (at: number) =>
        Effect.gen(function* () {
          emit({
            type: "recorded",
            previousSession: false,
            session,
            before: { at, source: 1, row: at },
            items: [{ id: "tail:" + at, at, kind: "assistant", text: "tail" }],
          });
          yield* waitOutsideDaemon(
            "Ink commits the newer tail",
            () => history().view.latest.recorded?.before?.at === at,
          );
        });
      return { history, asked, tail, emit, session };
    });
  const echo = (inputId?: string): ChatEntry => ({
    id: "n",
    at: 1,
    kind: "user",
    text: "/skill:review the diff",
    ...(inputId === undefined ? {} : { inputId }),
  });
  const receipt = { row: 17, status: "delivered", repeat: true, deliveredAt: 1 };

  it.effect("takes the id and the status with it, in a window detached from the tail", () =>
    Effect.gen(function* () {
      const { history, asked, tail } = yield* played(echo("pi:1"), {
        ...echo("pi:2"),
        id: "typed",
        text: "Typed.",
      });
      yield* tail(2);
      yield* waitOutsideDaemon("Ink asks for the late id", () => asked.length === 1);
      asked[0]!.resolve([{ ...receipt, repeat: false }]);
      expect(shown(history().view)).toHaveLength(3);
      yield* tail(3);
      yield* waitOutsideDaemon("Ink asks again on a commit", () => asked.length === 2);
      asked[1]!.resolve([{ ...receipt, inputId: "pi:1" }]);
      yield* waitOutsideDaemon(
        "Ink folds the echo into its Message",
        () => shown(history().view).length === 2,
      );
      expect(shown(history().view)).toEqual([
        {
          id: "message:m",
          text: "@review the diff",
          status: "delivered · possible repeat",
          aliases: ["n"],
        },
        { id: "typed", text: "Typed.", status: undefined, aliases: undefined },
      ]);
      expect(history().view.until).toBe(1);
      // The typed prompt has no Message, and every Message has its id: nothing is left to ask.
      yield* tail(4);
      expect(asked).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it("waits for the next commit to ask again after a receipt names only one Message", () => {
    const message = (row: number): ChatEntry => ({
      id: "message:" + row,
      receiptRow: row,
      at: row,
      kind: "message",
      text: "@review " + row,
      status: "delivered",
      deliveredAt: row,
    });
    const asked: (readonly number[])[] = [];
    let emit!: (event: ChatEvent) => void;
    const tail = (at: number) =>
      emit({
        type: "recorded",
        session: "s",
        previousSession: false,
        before: { at, source: 1, row: at },
        items: [{ id: "tail:" + at, at, kind: "assistant", text: "tail" }],
      });
    return Effect.gen(function* () {
      const history = yield* mount(
        {
          speaker: "human",
          settings: () => ({ open: "chat", click: "chat", hints: true }),
          prepare: () => {
            throw new Error("read-only visit");
          },
          follow: (_, send) => {
            emit = send;
            send({
              type: "recorded",
              session: "s",
              previousSession: false,
              items: [message(1), message(2)],
            });
            send({
              type: "native",
              session: "s",
              items: [echo("pi:1"), { ...echo("pi:2"), id: "n2", at: 2 }],
            });
            return {
              stop: () => {},
              page: () => Promise.resolve([]),
              receipts: (keys) => {
                asked.push(keys.map(({ row }) => row));
                return Promise.resolve([{ ...receipt, row: 1, inputId: "pi:1" }]);
              },
            };
          },
        },
        "thread-1",
      );
      tail(3);
      yield* waitOutsideDaemon(
        "Ink folds the first echo",
        () => shown(history().view).length === 3,
      );
      expect(asked).toEqual([[1, 2]]);
      tail(4);
      yield* waitOutsideDaemon("Ink asks on the next commit", () => asked.length > 1);
      expect(asked).toEqual([[1, 2], [2]]);
    }).pipe(Effect.scoped, Effect.runPromise);
  });

  it.effect("asks nothing for a Message while no prompt in the window has an unclaimed id", () =>
    Effect.gen(function* () {
      const { history, asked, tail } = yield* played(echo());
      yield* tail(2);
      yield* tail(3);
      expect(asked).toHaveLength(0);
      expect(shown(history().view)).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("asks when the echo itself comes after the last commit", () =>
    Effect.gen(function* () {
      const { history, asked, emit, session } = yield* played();
      // Overlaps the window, so the window still follows the native tail.
      emit({
        type: "recorded",
        session,
        previousSession: false,
        before: { at: 0, source: 1, row: 1 },
        items: [
          { id: "overlap", at: 1, kind: "assistant", text: "Earlier." },
          { id: "tail", at: 2, kind: "assistant", text: "tail" },
        ],
      });
      yield* waitOutsideDaemon(
        "Ink commits the newer tail",
        () => history().view.latest.recorded?.items.at(-1)?.id === "tail",
      );
      expect(history().view.until).toBeUndefined();
      expect(asked).toHaveLength(0);
      emit({ type: "native", session, items: [echo("pi:1")] });
      yield* waitOutsideDaemon("Ink asks for the echo's Message", () => asked.length === 1);
    }).pipe(Effect.scoped),
  );
});
