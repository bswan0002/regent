import { describe, expect, it } from "@effect/vitest";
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
