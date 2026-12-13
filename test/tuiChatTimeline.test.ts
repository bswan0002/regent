import { describe, it, expect } from "@effect/vitest";
import type { ConversationRow } from "../src/chat/conversation.ts";
import { anchorAt, makeTimeline, selectText, topIndex } from "../src/tui/chatTimeline.ts";
import { cells, seg, type Line } from "../src/tui/line.ts";

const words = (line: Line) => line.map((part) => part.text).join("");
const prose = Array.from({ length: 24 }, (_, i) => "station " + (i + 1)).join(" ");
const answer: ConversationRow = {
  id: "draft",
  at: 5,
  kind: "assistant",
  text: prose,
  status: "streaming",
};
const call: ConversationRow = { id: "tool", at: 4, kind: "tool", text: "read", status: "running" };
const last: ConversationRow = {
  id: "latest",
  at: 6,
  kind: "assistant",
  text: "later\n".repeat(20),
};

describe("reading a Chat", () => {
  it("follows the same words through prepends, a tool completion, a wider page and a saved final", () => {
    const layout = makeTimeline();
    const narrow = layout([call, answer, last], 23, "agent", true);
    const at = narrow.findIndex((line) => words(line.line).includes("station 7"));
    expect(at).toBeGreaterThan(1);
    const top = anchorAt(narrow, at);
    const updated: ConversationRow[] = [
      { id: "earlier", at: 1, kind: "user", text: "More\n".repeat(80) },
      { ...call, status: "done" },
      { id: "saved", aliases: ["draft"], at: 5, kind: "assistant", text: prose + " done." },
      last,
    ];
    const wide = layout(updated, 67, "agent", true);
    const reading = wide[topIndex(wide, 8, top)]!;
    expect(reading.id).toBe("saved");
    expect(words(reading.line)).toContain(words(narrow[at]!.line).split(" ")[0]);
    const restored = layout(updated, 23, "agent", true);
    expect(restored[topIndex(restored, 8, top)]!.line).toEqual(narrow[at]!.line);
    expect(topIndex(restored, 8, null)).toBe(restored.length - 8);
    expect(restored.every((row) => cells(row.line) <= 23)).toBe(true);
  });

  it("does not guess the sender of a bare native prompt", () => {
    const prompt: ConversationRow = { id: "x", at: 1, kind: "user", text: "/check" };
    const label = makeTimeline()([prompt], 30, "worker", true)[0]!.line;
    expect(words(label)).toContain("Prompt");
    expect(words(label)).not.toMatch(/You|Human/);
  });

  it("reuses unchanged Questions and answers but updates their content, headers and receipts", () => {
    const layout = makeTimeline();
    const entry: ConversationRow = {
      id: "answer",
      at: 1,
      kind: "message",
      question: "Which stop?",
      text: "East",
      author: "human",
      unread: "id",
    };
    const first = layout([entry, answer], 36, "one", true);
    const more = layout([{ ...entry }, { ...answer, text: prose + "!" }], 36, "one", true);
    expect(more[1]).toBe(first[1]);
    const seen: ConversationRow = {
      id: "answer",
      at: 1,
      kind: "message",
      question: "When?",
      text: "Soon",
      author: "human",
    };
    const fresh = layout([seen], 36, "two", false);
    const display = fresh.map((row) => words(row.line)).join(" ");
    expect(display).toContain("Question · two");
    expect(display).toContain("Human");
    expect(display).toContain("When?");
    expect(display).not.toMatch(/You|stop|East|●/);
    expect(fresh.every((row) => !row.unread)).toBe(true);
  });

  it("selects whole graphemes in either direction, including wide cells and style boundaries", () => {
    const content = [[seg("x東京"), seg("e\u0301", "info")], [seg("🛰️ and more")]];
    const from = { row: 0, col: 2 };
    const to = { row: 1, col: 1 };
    const drag = selectText(content, from, to);
    expect(drag.text).toBe("東京e\u0301\n🛰️");
    expect(drag).toEqual(selectText(content, to, from));
    expect(drag.lines.map(words)).toEqual(content.map(words));
    expect(drag.lines[0]?.[1]?.tint).toBe("selection");
    expect(content[0]?.[0]?.tint).toBeUndefined();
  });
});
