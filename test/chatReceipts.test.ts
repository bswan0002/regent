/** A real Daemon socket and the Ink history hook, without a local read observer. */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { ChatReceipts, type ChatEvent, type Receipt } from "../src/chat/operations.ts";
import { conversationRows, toLatest } from "../src/chat/conversation.ts";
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
