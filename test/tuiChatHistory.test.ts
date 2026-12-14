import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import type { ChatSource } from "../src/tui/chatSource.ts";
import { KEYS, renderTui } from "./tuiRender.ts";
import { thread } from "./tuiSample.ts";
import type { ChatEvent, LiveEvent, Receipt, RecordedEvent } from "../src/chat/operations.ts";
import { coalesceStreamingText } from "../src/tui/chatHistory.ts";
import { cells } from "../src/tui/line.ts";

const stream = (text: string, id = "a", session = "one"): LiveEvent => ({
  type: "live",
  session,
  items: [{ id, at: 1, kind: "assistant", text, status: "streaming" }],
  clipped: false,
});
const fixture = () => {
  const presented: ChatEvent[] = [];
  const scheduled = new Set<() => void>();
  const paint = coalesceStreamingText(
    (event) => presented.push(event),
    (fn) => {
      scheduled.add(fn);
      return () => scheduled.delete(fn);
    },
  );
  const advance = () => {
    const work = [...scheduled];
    scheduled.clear();
    for (const fn of work) fn();
  };
  return { ...paint, presented, scheduled, advance };
};

describe("streaming Chat paint", () => {
  it("paints immediately, retains one complete update and cancels on leave", () => {
    const { offer, advance, cancel, presented, scheduled } = fixture();
    offer(stream("a"));
    for (let n = 2; n <= 100; n++) offer(stream("a".repeat(n)));
    expect(presented).toEqual([stream("a")]);
    expect(scheduled.size).toBe(1);
    advance();
    expect(presented).toEqual([stream("a"), stream("a".repeat(100))]);
    offer(stream("and more"));
    cancel();
    expect(scheduled.size).toBe(0);
    advance();
    expect(presented).toHaveLength(2);
  });
  it("never defers a restriction or resurrects a provisional answer after completion", () => {
    const { offer, advance, presented } = fixture();
    const hidden: LiveEvent = {
      ...stream(""),
      items: [{ id: "a", at: 1, kind: "notice", text: "Unavailable" }],
    };
    offer(stream("a"));
    offer(stream("ab"));
    offer(hidden);
    advance();
    expect(presented).toEqual([stream("a"), hidden]);
    const final: LiveEvent = {
      ...stream(""),
      items: [{ id: "b", at: 2, kind: "assistant", text: "done" }],
    };
    offer(stream("d", "b"));
    offer(stream("do", "b"));
    offer(final);
    advance();
    expect(presented.slice(2)).toEqual([stream("d", "b"), final]);
  });
  it("keeps the order of live text and saved snapshots, and shows a new session immediately", () => {
    const { offer, advance, presented } = fixture();
    const saved: ChatEvent = { type: "native", items: [], session: "one" };
    offer(stream("a"));
    offer(stream("ab"));
    offer(saved);
    offer(stream("new", "a", "two"));
    advance();
    expect(presented).toEqual([stream("a"), stream("ab"), saved, stream("new", "a", "two")]);
  });
});

describe("Chat history during reconnect", () => {
  it.effect.each(["Ctrl+R", "automatic"] as const)(
    "drops a held page even if the same cursor returns on %s reconnect",
    (how) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })),
          () => Effect.sync(() => vi.useRealTimers()),
        );
        const pages: PromiseWithResolvers<readonly ChatEvent[]>[] = [];
        const session = "same";
        let reconnect: () => void;
        let visits = 0;
        const chat: ChatSource = {
          settings: () => ({ open: "chat", click: "chat", hints: true }),
          speaker: "human",
          prepare: () => {
            throw new Error("No sends while reading");
          },
          follow: (_, emit, lost) => {
            const snapshot = () => {
              emit({ type: "recorded", session, previousSession: false, items: [] });
              emit({ type: "live", session, driven: true, clipped: false, items: [] });
              emit({
                type: "native",
                session,
                before: "cursor",
                items: [{ id: "tail", kind: "user", text: "Visit " + ++visits, at: 2 }],
              });
            };
            reconnect = () => {
              lost("Disconnected");
              snapshot();
            };
            snapshot();
            return {
              stop: () => {},
              receipts: () => Promise.resolve([]),
              page: () => {
                const page = Promise.withResolvers<readonly ChatEvent[]>();
                pages.push(page);
                return page.promise;
              },
            };
          },
        };
        const tui = yield* renderTui(80, 24, { chat });
        yield* tui.emit({
          loaded: true,
          attention: [],
          threads: [thread("test", { attach: "running" })],
        });
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the first page while filling the viewport",
          () => tui.raw().includes("Visit 1") && tui.raw().includes("Loading older history"),
        );
        vi.advanceTimersByTime(24_000);
        expect(pages).toHaveLength(1);
        if (how === "Ctrl+R") yield* tui.press("\u0012");
        else reconnect!();
        yield* tui.renders(
          "the fresh tail and a replacement page request",
          () => tui.raw().includes("Visit 2") && pages.length === 2,
        );
        const page = (text: string): ChatEvent => ({
          type: "native",
          session,
          items: [{ id: text, at: 1, kind: "assistant", text }],
        });
        pages[0]!.resolve([page("Stale")]);
        pages[1]!.resolve([page("Fresh")]);
        yield* tui.renders("the current earlier page", () => tui.raw().includes("Fresh"));
        expect(tui.frames().join("\n")).not.toContain("Stale");
      }).pipe(Effect.scoped),
  );
});

interface Reading extends Pick<ChatSource, "read"> {
  readonly items?: RecordedEvent["items"];
  readonly opened?: (emit: (event: ChatEvent) => void) => void;
}

const readingOnly = (session: string, { items = [], opened, ...source }: Reading): ChatSource => ({
  ...source,
  settings: () => ({ open: "chat", click: "chat", hints: true }),
  speaker: "human",
  prepare: () => {
    throw new Error("No sends while reading");
  },
  follow: (_, emit) => {
    opened?.(emit);
    emit({ type: "recorded", session, previousSession: false, items });
    emit({ type: "native", session, items: [] });
    return {
      stop: () => {},
      receipts: () => Promise.resolve([]),
      page: () => Promise.resolve([]),
    };
  },
});

describe("a long review in Chat", () => {
  const review = [
    "## Standards review",
    "",
    "**Two findings** need a fix, and the rest of the change reads",
    "well. The **first one is\nblocking** in `src/tui/chatMarkdown.ts`.",
    "",
    "| Reviewer | Verdict | Finding |",
    "|---|---|---|",
    "| Standards | ⚠️ **Fix** | `selectText` copies the gutter when a drag starts on it |",
    "| Spec | ✅ Pass | Every criterion holds at 40 and 120 columns |",
    "",
    "```ts",
    "const raw = `**kept**`;",
    "```",
  ].join("\n");

  it.effect("looks the same streamed, saved and delegated, at every width", () =>
    Effect.gen(function* () {
      const session = "same";
      let send!: (event: ChatEvent) => void;
      const chat = readingOnly(session, { opened: (emit) => (send = emit) });
      const tui = yield* renderTui(100, 40, { chat });
      yield* tui.emit({ loaded: true, attention: [], threads: [thread("reviewer")] });
      yield* tui.press(KEYS.enter);
      yield* tui.renders("an empty Chat", () => tui.raw().includes("No conversation recorded"));
      const reviewRows = () => {
        const lines = tui.lines().map((line) => line.trim().replace(/^┃ ?/, ""));
        const from = lines.findIndex((line) => line === "Standards review");
        return lines.slice(from, lines.findLastIndex((line) => line.startsWith("│ const raw")) + 1);
      };
      send(stream(review.slice(0, review.indexOf(" copies")), "a", session));
      yield* tui.renders("a table still streaming", () => tui.raw().includes("└─"));
      expect(tui.lines().join("\n")).not.toMatch(/\*\*|\|---|`selectText/);
      send(stream(review, "a", session));
      yield* tui.renders("the whole review", () => tui.raw().includes("const raw"));
      const wide = reviewRows();
      expect(wide).toContain(
        "│ Standards │ ⚠️ Fix  │ `selectText` copies".replaceAll("`", "") +
          " the gutter when a drag starts on it │",
      );
      expect(wide.at(-1)).toBe("│ const raw = `**kept**`;");

      send({ type: "live", session, clipped: false, items: [] });
      send({
        type: "native",
        session,
        items: [{ id: "saved", at: 2, kind: "assistant", text: review }],
      });
      yield* tui.renders("the saved review", () => !tui.raw().includes("◌"));
      expect(reviewRows()).toEqual(wide);

      send({ type: "native", session, items: [] });
      send({
        type: "recorded",
        session,
        previousSession: false,
        items: [{ id: "message:1", at: 2, kind: "message", author: "regent:spec", text: review }],
      });
      yield* tui.renders("the delegated report", () => tui.raw().includes("regent:spec"));
      expect(reviewRows()).toEqual(wide);

      yield* tui.resize(30, 40);
      yield* tui.renders("labelled rows", () => !tui.raw().includes("└─"));
      const narrow = reviewRows().join(" ");
      expect(narrow).toContain("Verdict: ⚠️ Fix");
      expect(narrow).toContain("Finding: selectText copies");
      expect(tui.lines().every((line) => cells(line) <= 30)).toBe(true);
      yield* tui.resize(100, 40);
      yield* tui.renders("the table again", () => tui.raw().includes("└─"));
      expect(reviewRows()).toEqual(wide);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fills a zoomed pane, keeps its place across resizes and reads only what it shows",
    () =>
      Effect.gen(function* () {
        const session = "zoom";
        const read: string[] = [];
        const code = "const row = " + "cell + ".repeat(24) + "end;";
        const report = Array.from({ length: 12 }, (_, i) =>
          [
            `## Part ${i}`,
            `Finding ${i} ` + "explains the cause at length ".repeat(8),
            "```ts",
            `/* ${i} */ ${code}`,
            "```",
          ].join("\n"),
        ).join("\n");
        const chat = readingOnly(session, {
          items: [
            { id: "reply:old", at: 1, kind: "reply", text: "An older reply", unread: "old" },
            { id: "ask", at: 2, kind: "message", author: "human", text: "Review it" },
            { id: "reply:new", at: 3, kind: "reply", text: report, unread: "new" },
          ],
          read: (ids) => {
            read.push(...ids);
            return Promise.resolve();
          },
        });
        const tui = yield* renderTui(200, 40, { chat });
        yield* tui.emit({ loaded: true, attention: [], threads: [thread("reviewer")] });
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the end of the report", () => tui.raw().includes("/* 11 */"));
        const line = (text: string) => tui.lines().find((row) => row.includes(text));
        // The code is on one row, from the pane's left edge.
        expect(line("/* 11 */")).toBe(`  │ /* 11 */ ${code}`);
        expect(cells(line("Finding 11")!)).toBeLessThanOrEqual(102);
        yield* tui.press("\u001B[5~");
        yield* tui.renders("an earlier part", () => tui.raw().includes("↓"));
        const reading = tui.lines();
        const first = reading
          .slice(2)
          .join(" ")
          .match(/Part (\d+)|\/\* (\d+) \*\//)!;
        for (const width of [60, 24, 120]) {
          yield* tui.resize(width, 40);
          yield* tui.renders(`${width} columns`, () => cells(tui.lines()[1]!) <= width);
          expect(tui.lines().every((row) => cells(row) <= width)).toBe(true);
          expect(tui.raw()).toContain(first[1] ? `Part ${first[1]}` : `/* ${first[2]} */`);
        }
        yield* tui.resize(200, 40);
        yield* tui.renders("the wide pane again", () => tui.raw().includes(code));
        expect(tui.lines()).toEqual(reading);
        yield* tui.renders("a receipt for the report", () => read.includes("new"));
        expect(read).not.toContain("old");
      }).pipe(Effect.scoped),
  );
});

describe("a late input id while reading earlier rows", () => {
  it.effect("folds the echo above the reader's place, and reads nothing below it", () =>
    Effect.gen(function* () {
      const session = "late";
      const read: string[] = [];
      const asked: PromiseWithResolvers<readonly Receipt[]>[] = [];
      let send!: (event: ChatEvent) => void;
      const lines = (name: string, count: number) =>
        Array.from({ length: count }, (_, i) => `${name} ${i}.`).join("\n");
      const chat: ChatSource = {
        ...readingOnly(session, {}),
        read: (ids) => {
          read.push(...ids);
          return Promise.resolve();
        },
        follow: (_, emit) => {
          send = emit;
          emit({
            type: "recorded",
            session,
            previousSession: false,
            items: [
              {
                id: "message:m",
                receiptRow: 17,
                at: 1,
                kind: "message",
                author: "human",
                text: "@review the diff",
                status: "delivered",
                deliveredAt: 1,
              },
              { id: "turn:t", at: 3, kind: "assistant", text: lines("Finding", 40) },
              {
                id: "message:q",
                receiptRow: 18,
                at: 4,
                kind: "message",
                author: "human",
                text: "And this.",
                status: "pending",
                pendingDelivery: "bare",
              },
              { id: "turn:u", at: 5, kind: "assistant", text: lines("Later", 20) },
            ],
          });
          emit({
            type: "native",
            session,
            items: [
              { id: "n", at: 2, kind: "user", text: "/skill:review the diff", inputId: "pi:1" },
            ],
          });
          return {
            stop: () => {},
            page: () => Promise.resolve([]),
            receipts: () => {
              const answer = Promise.withResolvers<readonly Receipt[]>();
              asked.push(answer);
              return answer.promise;
            },
          };
        },
      };
      const tui = yield* renderTui(80, 24, { chat });
      yield* tui.emit({ loaded: true, attention: [], threads: [thread("reviewer")] });
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the end of the findings", () => tui.raw().includes("Later 19."));
      yield* tui.press("\u001B[5~");
      yield* tui.renders("earlier findings", () => /Finding 39[^]*And this/.test(tui.raw()));
      const place = () => tui.raw().match(/Finding \d+\./g);
      const reading = place();

      send({
        type: "recorded",
        session,
        previousSession: false,
        before: { at: 6, source: 2, row: 1 },
        items: [{ id: "reply:r", at: 6, kind: "reply", text: "Unseen.", unread: "r" }],
      });
      yield* tui.renders("the request for the late id", () => asked.length === 1);
      asked[0]!.resolve([
        { row: 17, status: "delivered", repeat: false, deliveredAt: 1, inputId: "pi:1" },
        { row: 18, status: "failed", repeat: false, deliveredAt: null },
      ]);
      yield* tui.renders("the other receipt of that answer", () => tui.raw().includes("failed"));
      expect(place()).toEqual(reading);

      for (let i = 0; i < 6 && !tui.raw().includes("@review the diff"); i++)
        yield* tui.press("\u001B[5~");
      yield* tui.renders("the authored Message", () => tui.raw().includes("@review the diff"));
      expect(tui.raw()).not.toContain("/skill:review");
      expect(read).toEqual([]);
      expect(asked).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
