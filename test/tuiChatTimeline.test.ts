import { describe, it, expect } from "@effect/vitest";
import type { ConversationRow } from "../src/chat/conversation.ts";
import {
  anchorAt,
  makeTimeline,
  selectText,
  topIndex,
  type ChatLine,
} from "../src/tui/chatTimeline.ts";
import { showsText } from "../src/tui/chatMarkdown.ts";
import { cells, seg, type Line } from "../src/tui/line.ts";

const words = (line: Line) => line.map((part) => part.text).join("");
const copy = (rows: readonly ChatLine[]) =>
  selectText(rows, { row: 0, col: 0 }, { row: rows.length - 1, col: 100 }).text;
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

const localTime = (hours: number, minutes: number) =>
  // @effect-diagnostics-next-line globalDate:off -- Chat shows the machine's own time zone, so this builds a time in it.
  new Date(2026, 11, 4, hours, minutes).getTime();

/** What the first line of a typed Message shows. */
const heading = (at: number, width: number) =>
  words(
    makeTimeline()(
      [{ id: "m", at, kind: "message", author: "human", text: "ping" }],
      width,
      "reader",
      true,
    )[0]!.line,
  );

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

  it("names the sender of a native prompt only when the harness recorded a person", () => {
    const prompt: ConversationRow = { id: "x", at: 1, kind: "user", text: "/check" };
    const label = (row: ConversationRow, human: boolean) =>
      words(makeTimeline()([row], 30, "worker", human)[0]!.line);
    const typed = { ...prompt, author: "human" };
    expect(label(typed, true)).toMatch(/^┃ You /);
    expect(label(typed, false)).toMatch(/^┃ Human /);
    for (const human of [true, false]) expect(label(prompt, human)).toMatch(/^┃ Prompt /);
  });

  it.each([
    [0, 0, "12:00 AM"],
    [0, 5, "12:05 AM"],
    [9, 7, "9:07 AM"],
    [12, 0, "12:00 PM"],
    [17, 3, "5:03 PM"],
    [23, 59, "11:59 PM"],
  ])("labels a Message sent at %i h %i min local time with %s", (hours, minutes, shown) => {
    expect(heading(localTime(hours, minutes), 60)).toBe("┃ You  " + shown);
  });

  it("shows a time whole or not at all", () => {
    expect(heading(localTime(17, 3), 12)).toBe("You  5:03 PM");
    expect(heading(localTime(17, 3), 11)).toBe("You");
    expect(heading(localTime(22, 3), 13)).toBe("You  10:03 PM");
    expect(heading(localTime(22, 3), 12)).toBe("You");
  });

  it("formats what an agent wrote alike however it arrived, and leaves typed text alone", () => {
    const text = "## Review\n**Two** findings in `Chat.ts`";
    const shownAs = (row: Partial<ConversationRow>) =>
      makeTimeline()([{ id: "r", at: 1, kind: "assistant", text, ...row }], 60, "agent", true)
        .filter((line) => line.offset >= 0)
        .map((line) => words(line.line).replace(/^┃ /, ""));
    const formatted = ["Review", "Two findings in Chat.ts"];
    const typed = text.split("\n");
    expect(shownAs({})).toEqual(formatted);
    expect(shownAs({ status: "streaming" })).toEqual(formatted);
    expect(shownAs({ kind: "reply" })).toEqual(formatted);
    expect(shownAs({ kind: "message", author: "alpha:reviewer" })).toEqual(formatted);
    expect(shownAs({ kind: "message", author: "human" })).toEqual(typed);
    expect(shownAs({ kind: "user" })).toEqual(typed);
    // A wait's result quotes a command's output.
    expect(shownAs({ kind: "message", author: "regent" })).toEqual(typed);
    const asked = makeTimeline()(
      [{ id: "q", at: 1, kind: "message", author: "human", question: text, text: "**Yes**" }],
      60,
      "agent",
      true,
    ).map((line) => words(line.line).replace(/^┃ /, ""));
    expect(asked).toEqual(expect.arrayContaining([...formatted, "**Yes**"]));
  });

  it("returns to the same table row after a resize and while later rows stream in", () => {
    const layout = makeTimeline();
    const report = (count: number): ConversationRow => ({
      ...answer,
      text:
        "# Review\n\n| Reviewer | File | Finding |\n|---|---|---|\n" +
        Array.from(
          { length: count },
          (_, i) => `| Reviewer ${i} | \`src/file${i}.ts\` | Finding ${i} wraps over ✅ lines |\n`,
        ).join(""),
    });
    const wide = layout([report(20)], 46, "agent", true);
    const at = wide.findIndex((line) => words(line.line).includes("src/file7.ts"));
    const top = anchorAt(wide, at);
    const reading = (width: number, count: number) => {
      const lines = layout([report(count)], width, "agent", true);
      expect(lines.every((line) => cells(line.line) <= width)).toBe(true);
      return lines.slice(topIndex(lines, 6, top)).map((line) => words(line.line));
    };
    for (const width of [18, 30, 100]) {
      const first = reading(width, 20).slice(0, 6).join(" ");
      expect(first).toMatch(/Finding 7|file7|Reviewer 7/);
    }
    expect(reading(46, 20)[0]).toBe(words(wide[at]!.line));
    expect(reading(46, 25)[0]).toBe(words(wide[at]!.line));
  });

  it("wraps prose to a readable measure while tables, code and output use the whole pane", () => {
    const sentence = Array.from({ length: 60 }, (_, i) => "word" + i).join(" ");
    const path = "/srv/" + "nested/".repeat(17) + "file.ts";
    const code = "const x = " + "a + ".repeat(38) + "b;";
    const text = [
      sentence,
      "",
      "- " + sentence,
      "",
      "See " + path + " " + sentence,
      "",
      "```ts",
      code,
      "```",
      "",
      "| File | Finding |",
      "|---|---|",
      "| a.ts | " + "long finding ".repeat(12).trim() + " |",
    ].join("\n");
    const show = (row: Partial<ConversationRow>, width: number) =>
      makeTimeline()([{ ...answer, text, ...row }], width, "agent", true).map((r) => words(r.line));
    const wide = show({}, 196);
    const prose = wide.filter((line) => /word\d/.test(line));
    expect(prose.every((line) => cells(line) <= 100)).toBe(true);
    expect(Math.max(...prose.map((line) => cells(line)))).toBeGreaterThan(90);
    expect(wide).toContain(path);
    expect(wide).toContain("│ " + code);
    expect(wide.find((line) => line.includes("a.ts"))).toContain("long finding ".repeat(12).trim());
    const output = show({ kind: "message", author: "regent", text: sentence }, 196);
    expect(Math.max(...output.map((line) => cells(line)))).toBeGreaterThan(180);
    for (const width of [1, 2, 5, 23, 24, 60, 99, 102, 140])
      expect(show({}, width).every((line) => cells(line) <= width)).toBe(true);
  });

  it("marks what was sent to the Thread with a bar and a label, without any colour", () => {
    const rows: ConversationRow[] = [
      { id: "a", at: 1, kind: "message", author: "human", text: "Please check\n\nboth files" },
      { id: "b", at: 2, kind: "assistant", text: "Looking." },
      { id: "c", at: 3, kind: "tool", text: "read", status: "done" },
      { id: "d", at: 4, kind: "tool", text: "bash", status: "failed" },
      { id: "e", at: 5, kind: "message", author: "app:spec", text: "> quoted\n\n```\ncode\n```\n" },
      { id: "f", at: 6, kind: "reply", text: "Done." },
    ];
    const lines = makeTimeline()(rows, 40, "worker", true);
    const shown = lines.map((row) => words(row.line).replace(/  \d?\d:\d\d [AP]M$/, ""));
    expect(shown).toEqual([
      "┃ You",
      "┃ Please check",
      "┃ ",
      "┃ both files",
      "",
      "worker",
      "Looking.",
      "",
      "  ↳ Tool · read  ✓",
      "  ↳ Tool · bash  × failed",
      "",
      "┃ app:spec",
      "┃ │ quoted",
      "┃ ",
      "┃ │ code",
      "",
      "worker  Inbox",
      "Done.",
    ]);
    const sent = lines.filter((row) => row.id === "e" && row.offset >= 0);
    expect(copy(sent)).toBe("quoted\n\ncode");
    const tight = makeTimeline()(rows, 16, "worker", true).map((row) => words(row.line));
    expect(tight.join("\n")).not.toContain("┃");
    expect(tight).toContain("Please check");
    expect(tight).toContain("↳ Tool · read  ✓");
  });

  it("keeps a wrapped prompt's words across widths, with or without its bar", () => {
    const layout = makeTimeline();
    const rows: ConversationRow[] = [
      { id: "ask", at: 1, kind: "message", author: "human", text: prose + "\n" + prose },
      last,
    ];
    const lines = layout(rows, 40, "agent", true);
    const at = lines.findIndex((row) => words(row.line).includes("station 14"));
    const top = anchorAt(lines, at);
    for (const width of [12, 23, 24, 60, 196]) {
      const other = layout(rows, width, "agent", true);
      const reading = other[topIndex(other, 5, top)]!;
      expect(reading.id).toBe("ask");
      expect(reading.offset).toBeLessThanOrEqual(top!.offset);
      expect(copy(other.filter((row) => row.id === "ask" && row.offset >= 0))).toBe(
        prose + "\n" + prose,
      );
    }
    const back = layout(rows, 40, "agent", true);
    expect(topIndex(back, 5, top)).toBe(at);
  });

  it("offers a receipt only for rows that show some of the Message", () => {
    const entry: ConversationRow = {
      id: "m",
      at: 1,
      kind: "message",
      author: "app:spec",
      text: "First\n\n```ts\n\nlast\n```",
      unread: "m",
    };
    const rows = makeTimeline()([entry], 40, "agent", true);
    expect(
      rows.filter((row) => row.unread && showsText(row)).map((row) => words(row.line)),
    ).toEqual(["┃ First", "┃ │ ts", "┃ │ last"]);
  });

  it("keeps decoration out of receipts and copies, and typed text whole", () => {
    const at = (row: Partial<ConversationRow>) =>
      makeTimeline()(
        [{ id: "m", at: 1, kind: "message", author: "app:spec", text: "", ...row }],
        40,
        "agent",
        true,
      );
    const quoted = at({ text: "> Intro\n> # Next", unread: "m" });
    expect(quoted.map((row) => [words(row.line), showsText(row)]).slice(1)).toEqual([
      ["┃ │ Intro", true],
      ["┃ │ ", false],
      ["┃ │ Next", true],
    ]);
    const typed = at({ author: "human", text: "one  \n  two\n\n" });
    expect(copy(typed.slice(1))).toBe("one  \n  two\n\n");
    expect(copy(typed)).toMatch(/^You  \d?\d:\d\d [AP]M\none/);
    expect(selectText(typed, { row: 0, col: 0 }, { row: 0, col: 1 }).text).toBe("");
  });

  it("returns to the space above a heading when the table before it changes form", () => {
    const text = `| ${"x".repeat(600)} | B |\n|---|---|\n|1|2|\n# End\nbody`;
    const at = (width: number) => makeTimeline()([{ ...answer, text }, last], width, "agent", true);
    const spacer = (lines: readonly ChatLine[]) =>
      lines.findIndex((line) => line.decoration === "spacer");
    const top = anchorAt(at(24), spacer(at(24)));
    for (const width of [8, 23, 60, 196])
      expect(topIndex(at(width), 5, top)).toBe(spacer(at(width)));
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

  it("copies the selected code without its language, gutters or terminal wraps", () => {
    const code =
      'const key = label.normalize("NFKC");\n  return index.find(key);\n\n  // 東京   café';
    const row: ConversationRow = { ...answer, text: "```typescript\n" + code + "\n```" };
    for (const width of [7, 15, 34, 100]) {
      const lines = makeTimeline()([row], width, "agent", true).slice(1);
      expect(copy(lines)).toBe(code);
    }
  });

  it("joins prose using the dropped spaces, retaining list markers and hard breaks", () => {
    const text =
      "1. Hello   **world**! \u001b]52;c;secret\u0007Again\n> one two  three\n\n- abcdefghijk\nplain";
    for (const width of [7, 12, 14, 100]) {
      const lines = makeTimeline()([{ ...answer, text }], width, "agent", true).slice(1);
      expect(copy(lines)).toBe("1. Hello   world! Again\none two  three\n\n• abcdefghijk\nplain");
    }
  });

  it("keeps tabs in selected code even when a tab crosses a soft wrap", () => {
    const code = "build:\n\tvp run build\n\t# 界\t\t  flag";
    for (const width of [5, 9, 12, 100]) {
      const rows = makeTimeline()(
        [{ ...answer, text: "~~~make\n" + code + "\n~~~" }],
        width,
        "agent",
        true,
      );
      expect(copy(rows.slice(1))).toBe(code);
    }
    const rows = makeTimeline()([{ ...answer, text: "~~~\n\tbuild" }], 12, "agent", true);
    expect(selectText(rows, { row: 1, col: 2 }, { row: 1, col: 3 }).text).toBe("  ");
  });

  it("copies only the selected part of a wrap at the edge of the viewport", () => {
    const lines = makeTimeline()(
      [{ ...answer, text: "> start  東京abcdef" }],
      7,
      "agent",
      true,
    ).slice(2);
    expect(copy(lines)).toBe("東京abcdef");
    expect(selectText(lines, { row: 0, col: 5 }, { row: 1, col: 4 }).text).toBe("京abcd");
  });

  it("selects whole graphemes in either direction, including wide cells and style boundaries", () => {
    const content = [[seg("x東京"), seg("e\u0301", "info")], [seg("🛰️ and more")]];
    const from = { row: 0, col: 2 };
    const to = { row: 1, col: 1 };
    const lines = content.map((line, offset) => ({ line, offset, id: "example", at: 1 }));
    const drag = selectText(lines, from, to);
    expect(drag.text).toBe("東京e\u0301\n🛰️");
    expect(drag).toEqual(selectText(lines, to, from));
    expect(drag.lines.map(words)).toEqual(content.map(words));
    expect(drag.lines[0]?.[1]?.tint).toBe("selection");
    expect(content[0]?.[0]?.tint).toBeUndefined();
  });
});
