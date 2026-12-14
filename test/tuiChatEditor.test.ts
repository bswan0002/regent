import { describe, expect, it } from "@effect/vitest";
import type { Key } from "ink";
import {
  acceptMention,
  clickDraft,
  type Draft,
  editDraft,
  editorView,
  emptyDraft,
  openDirectory,
  pasteDraft,
  restoreDraft,
  triggerOf,
} from "../src/tui/chatEditor.ts";
import { cells, type Line } from "../src/tui/line.ts";

const draft = (text: string) => pasteDraft(emptyDraft, text);
const key = (d: Draft, fields: Partial<Key>, input = "", width = 18, rows = 4) =>
  editDraft(d, input, fields as Key, width, rows);
const ctrl = (d: Draft, input: string) => key(d, { ctrl: true }, input);
const text = (lines: ReadonlyArray<Line>) =>
  lines.map((line) => line.map((part) => part.text).join(""));
const selected = (d: Draft) =>
  d.text.slice(Math.min(d.anchor, d.cursor), Math.max(d.anchor, d.cursor));

describe("draft editing", () => {
  it("keeps indentation and pasted breaks, removes terminal controls and normalizes CRLF", () => {
    const d = draft("  1\r\n\t2\r3  \n\x1b[31mred\x1b[0m\0\x7f\x9f\u202e!");
    expect(d.text).toBe("  1\n\t2\n3  \nred!");
    expect(text(editorView(d, 24, 4).lines)).toEqual(["  1", "    2", "3  ", "red! "]);
    const range = key(d, { home: true, shift: true });
    expect(pasteDraft(range, "\x1b[2J\x07")).toBe(range);
  });

  it("keeps Return for the owner, accepts Ink linefeed, Ctrl+J and modified Return", () => {
    const d = draft("hi");
    expect(key(d, { return: true }, "\r")).toBe(d);
    expect(key(d, { return: true, shift: true }, "\r").text).toBe("hi\n");
    expect(key(d, { return: true, meta: true }, "\r").text).toBe("hi\n");
    expect(ctrl(d, "j").text).toBe("hi\n");
    expect(key(d, {}, "\n").text).toBe("hi\n");
    expect(key(d, { tab: true }).text).toBe("hi\t");
    expect(key(d, { eventType: "release" }, "i")).toBe(d);
  });

  it("moves through and deletes whole graphemes assembled in separate input events", () => {
    let d = emptyDraft;
    for (const value of ["a", "\u0301", "👩", "🏽", "\u200d", "💻", "界"]) {
      d = key(d, {}, value);
    }
    const left = key(d, { leftArrow: true });
    expect(left.cursor).toBe("á👩🏽‍💻".length);
    expect(key(left, { delete: true }).text).toBe("á👩🏽‍💻");
    const back = key(left, { backspace: true });
    expect(back.text).toBe("á界");
    expect(key(back, { backspace: true }).text).toBe("界");
    const joined = pasteDraft(key(draft("👩💻"), { leftArrow: true }), "\u200d");
    expect(joined.cursor).toBe("👩‍💻".length);
    expect(key(joined, { backspace: true }).text).toBe("");
  });

  it("snaps word motions to graphemes even when the segmenters disagree", () => {
    // An Arabic number sign and the following symbol form one grapheme but separate words.
    const d = draft("\u0600漢");
    const left = key(d, { ctrl: true, leftArrow: true });
    expect(left.cursor).toBe(0);
    expect(key(left, { meta: true, rightArrow: true }).cursor).toBe(2);
    expect(ctrl(d, "w").text).toBe("");
  });

  it("uses logical home and end, document boundaries and word deletion", () => {
    const d = draft("one two\nthree four");
    const start = ctrl(d, "a");
    expect(start.cursor).toBe(8);
    expect(ctrl(start, "e").cursor).toBe(d.text.length);
    expect(key(start, { home: true, ctrl: true }).cursor).toBe(0);
    const word = key(d, { leftArrow: true, meta: true });
    expect(word.cursor).toBe(14);
    expect(key(word, { rightArrow: true, ctrl: true }).cursor).toBe(d.text.length);
    expect(ctrl(word, "w").text).toBe("one two\nfour");
    expect(key(word, { ctrl: true, delete: true }).text).toBe("one two\nthree ");
    expect(ctrl(start, "k").text).toBe("one two\n");
    expect(ctrl(word, "u").text).toBe("one two\nfour");
    expect(key(start, { backspace: true }).text).toBe("one twothree four");
  });

  it("extends and replaces selections in either direction, with undo and redo", () => {
    const range = key(draft("alpha\nbeta"), { shift: true, home: true });
    expect(selected(range)).toBe("beta");
    expect(key(range, { rightArrow: true }).cursor).toBe(10);
    expect(key(range, { leftArrow: true }).cursor).toBe(6);
    expect(key(range, { delete: true }).text).toBe("alpha\n");
    const changed = pasteDraft(range, "B\nC");
    expect(changed.text).toBe("alpha\nB\nC");
    const undone = ctrl(changed, "z");
    expect(selected(undone)).toBe("beta");
    expect(ctrl(undone, "y").text).toBe(changed.text);
    expect(ctrl(key(undone, {}, "d"), "y").text).toBe("alpha\nd");
    const all = key(key(undone, { ctrl: true, home: true }), {
      ctrl: true,
      shift: true,
      end: true,
    });
    expect(selected(all)).toBe(all.text);
  });

  it("caps history without retaining a linked chain of prior drafts", () => {
    let d = emptyDraft;
    for (let i = 0; i < 40; i++) d = key(d, {}, "x");
    for (let i = 0; i < 40; i++) d = ctrl(d, "z");
    expect(d.text).toBe("x".repeat(8));
    for (let i = 0; i < 40; i++) d = ctrl(d, "y");
    expect(d.text).toBe("x".repeat(40));
  });

  it("accepts a large block and visibly declines an oversized edit as a unit", () => {
    const full = draft("x".repeat(65536));
    expect(full.text).toHaveLength(65536);
    const { lines, above, below } = editorView(full, 48, 3);
    expect(above).toBeGreaterThan(1000);
    expect(below).toBe(0);
    expect(lines).toHaveLength(3);
    const declined = pasteDraft(full, "suffix");
    expect(declined.warning).toBeTruthy();
    expect(key(declined, { leftArrow: true }).warning).toBe(declined.warning);
    expect(declined.text).toBe(full.text);
    expect(key(declined, { backspace: true }).warning).toBeUndefined();
    expect(ctrl(full, "z").text).toBe("");
  });
});

describe("draft layout and hit testing", () => {
  it("keeps the requested column across short lines and wide glyphs", () => {
    const d = draft("abcde\n1\n界abc");
    const left = key(d, { leftArrow: true });
    const short = key(left, { upArrow: true });
    expect(editorView(short, 18, 4)).toMatchObject({ cursorRow: 1, cursorColumn: 1 });
    const top = key(short, { upArrow: true });
    expect(editorView(top, 18, 4)).toMatchObject({ cursorRow: 0, cursorColumn: 4 });
    const range = key(key(top, { downArrow: true, shift: true }), { downArrow: true, shift: true });
    expect(selected(range)).toBe("e\n1\n界ab");
    expect(
      editorView(range, 18, 4)
        .lines.flat()
        .some((part) => part.tint === "selection"),
    ).toBe(true);
  });

  it("addresses both cells of a wide glyph, tabs and a soft-wrapped range without drift", () => {
    const d = draft("a界b\tc");
    const caret = clickDraft(d, 5, 3, 2, 0);
    expect(caret.cursor).toBe(1);
    expect(editorView(caret, 5, 3)).toMatchObject({ cursorRow: 0, cursorColumn: 1 });
    const across = clickDraft(caret, 5, 3, 3, 1, true);
    expect(selected(across)).toBe("界b");
    expect(clickDraft(across, 5, 3, 8, 2).cursor).toBe(d.text.length);
    expect(key(caret, { downArrow: true }, "", 5, 3).cursor).toBe(3);
    expect(clickDraft(caret, 12, 3, 8, 0).cursor).toBe(4);
  });

  it("scrolls only at the viewport edge and ignores clicks outside the drawn rows", () => {
    const bottom = draft("a\nb\nc\nd\ne\nf");
    const at = (d: Draft) => editorView(d, 10, 3);
    const move = (d: Draft, fields: Partial<Key>) => key(d, fields, "", 10, 3);
    expect(at(bottom)).toMatchObject({ above: 3, below: 0, cursorRow: 2 });
    const top = clickDraft(bottom, 10, 3, 0, 0);
    expect(at(top)).toMatchObject({ above: 3, below: 0, cursorRow: 0 });
    const earlier = move(top, { upArrow: true });
    expect(at(earlier)).toMatchObject({ above: 2, below: 1, cursorRow: 0 });
    expect(at(move(earlier, { downArrow: true }))).toMatchObject({
      above: 2,
      below: 1,
      cursorRow: 1,
    });
    expect(clickDraft(top, 10, 3, 0, 3)).toBe(top);
    expect(clickDraft(top, 10, 3, 0, -1)).toBe(top);
  });

  it("always shows one complete cursor through narrow, wide and narrow wraps", () => {
    const d = draft("  \n🇫🇷 🧑🏾‍🔧\ná\t界\n\nxyz  ");
    for (const width of [1, 2, 3, 4, 8, 39, 5, 3]) {
      let current = d;
      for (let index = 0; index <= 18; index++) {
        const view = editorView(current, width, 3);
        expect(view.lines.length).toBeLessThanOrEqual(3);
        expect(view.lines.every((line) => cells(line) <= width)).toBe(true);
        expect(view.lines.flat().filter((part) => part.role === "cursor")).toHaveLength(1);
        expect(clickDraft(current, width, 3, view.cursorColumn, view.cursorRow).cursor).toBe(
          current.cursor,
        );
        current = key(current, { leftArrow: true }, "", width, 3);
      }
    }
  });
});

describe("mentions", () => {
  const path = (target: string) => ({
    kind: target.endsWith("/") ? ("directory" as const) : ("file" as const),
    target,
  });
  /** Types `before`, accepts `target` for its `@`, then goes on with `after`. */
  const picked = (before: string, target: string, after = "") => {
    const d = draft(before);
    return pasteDraft(acceptMention(d, triggerOf(d)!, path(target)), after);
  };
  const named = (d: Draft) => d.mentions.map(({ start, end }) => d.text.slice(start, end));

  it("starts at an @ that begins a word, and never from text alone", () => {
    expect(triggerOf(draft("see @src/ch"))).toEqual({ at: 4, query: "src/ch" });
    expect(triggerOf(draft("@"))).toEqual({ at: 0, query: "" });
    for (const none of ["mail ben@example", "@one two", "plain", "@日本 "])
      expect(triggerOf(draft(none))).toBeNull();
    expect(draft("@src/tui/Chat.ts").mentions).toEqual([]);
  });

  it("replaces only what was typed, and keeps the text around it", () => {
    let d = draft("修 @ch then 👩🏽‍💻");
    d = { ...d, cursor: 5, anchor: 5 };
    d = acceptMention(d, triggerOf(d)!, path("my docs/日本 語.md"));
    expect(d.text).toBe("修 @my docs/日本 語.md then 👩🏽‍💻");
    expect(named(d)).toEqual(["@my docs/日本 語.md"]);
    expect(triggerOf(d)).toBeNull();
    expect(picked("@a", "a.ts").text).toBe("@a.ts ");
    const line = editorView(picked("see @a", "a.ts"), 30, 1).lines[0]!;
    expect(line.find(({ role }) => role === "link")?.text).toBe("@a.ts");
  });

  it("goes on searching inside a directory whose name has a space", () => {
    const d = draft("see @my");
    const at = triggerOf(d)!;
    const inside = openDirectory(d, at, "my docs/");
    expect(inside.mentions).toEqual([]);
    const opened = { at: at.at, query: "my docs/" };
    expect(triggerOf(inside)).toBeNull();
    expect(triggerOf(pasteDraft(inside, "re"), opened)).toEqual({ at: 4, query: "my docs/re" });
    expect(triggerOf(pasteDraft(inside, "re a"), opened)).toBeNull();
  });

  it("moves with the text around it, and repeats", () => {
    let d = picked("@a", "a.ts", "and @a");
    d = pasteDraft(acceptMention(d, triggerOf(d)!, path("a.ts")), "ok.");
    expect(named(d)).toEqual(["@a.ts", "@a.ts"]);
    d = pasteDraft(key(d, { home: true }), "Read ");
    expect(named(d)).toEqual(["@a.ts", "@a.ts"]);
    expect(d.mentions.map(({ start }) => start)).toEqual([5, 15]);
  });

  it("is text again once its own text changes, until an undo", () => {
    const d = picked("@a", "a.ts");
    const atEnd = key(d, { backspace: true });
    expect(named(atEnd)).toEqual(["@a.ts"]);
    expect(named(key(atEnd, {}, ","))).toEqual(["@a.ts"]);
    expect(named(key(atEnd, {}, "を"))).toEqual(["@a.ts"]);
    const cut = key(atEnd, { backspace: true });
    expect(cut.text).toBe("@a.t");
    expect(cut.mentions).toEqual([]);
    // Typing the same text back selects nothing.
    expect(key(cut, {}, "s").mentions).toEqual([]);
    expect(named(ctrl(cut, "z"))).toEqual(["@a.ts"]);
    expect(key(atEnd, {}, "x").mentions).toEqual([]);
    expect(key(key(atEnd, {}, "."), {}, "bak").mentions).toEqual([]);
    expect(key(key(d, { home: true }), {}, "x").mentions).toEqual([]);
    const inside = key(key(d, { home: true }), { rightArrow: true });
    expect(key(inside, {}, "x").mentions).toEqual([]);
  });

  it("names another skill once a colon and more follow, and not another path", () => {
    const after = (target: ReturnType<typeof path> | { kind: "skill"; target: string }) => {
      const d = draft("@re");
      const bare = key(acceptMention(d, triggerOf(d)!, target), { backspace: true });
      return [":", ":docs", ":12"].map((text) => named(pasteDraft(bare, text)).length);
    };
    expect(after({ kind: "skill", target: "review" })).toEqual([1, 0, 0]);
    expect(after(path("re.ts"))).toEqual([1, 1, 1]);
  });

  it("comes back before what was written since", () => {
    const sent = picked("see @a", "a.ts");
    const d = restoreDraft(sent, picked("@b", "b/"));
    expect(d.text).toBe("see @a.ts @b/ ");
    expect(named(d)).toEqual(["@a.ts", "@b/"]);
  });
});
