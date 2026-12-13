import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import type { ChatSource } from "../src/tui/chatSource.ts";
import { KEYS, renderTui } from "./tuiRender.ts";
import { thread } from "./tuiSample.ts";
import type { ChatEvent, LiveEvent } from "../src/chat/operations.ts";
import { coalesceStreamingText } from "../src/tui/chatHistory.ts";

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
          settings: () => ({ open: "chat", click: "chat" }),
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
