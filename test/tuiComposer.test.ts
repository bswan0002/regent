/**
 * The Inbox's composer (#548, spec `docs/research/tui-redesign.md`, Inbox, "How you act"): its
 * prompt, its wrapping under the prompt, its cursor, and how keys edit its text, as pure functions
 * of the text and a width. The app's frames are in `tuiInbox.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import type { Key } from "ink";
import {
  composerLines,
  composerRows,
  edited,
  replyPurpose,
  sendable,
  withTyped,
} from "../src/tui/composer.ts";
import { inboxRows, noDetails } from "../src/tui/inbox.ts";
import { cells, type Line } from "../src/tui/line.ts";
import { INBOX_SAMPLE } from "./tuiSample.ts";

const rows = inboxRows({
  attention: INBOX_SAMPLE.attention,
  threads: INBOX_SAMPLE.threads,
  details: noDetails,
  showRead: false,
  project: null,
});
const lead = rows.find((row) => row.what === "message" && row.name === "lead")!;

const key = (fields: Partial<Key> = {}) =>
  ({
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageUp: false,
    pageDown: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    ...fields,
  }) as Key;

/** The lines as text, the cursor shown as `█`. */
const text = (lines: ReadonlyArray<Line>) =>
  lines.map((line) => line.map((part) => (part.role === "cursor" ? "█" : part.text)).join(""));

describe("the composer", () => {
  it("keeps the last lines, where the cursor is, past its most", () => {
    const composing = { row: lead, purpose: "reply" as const, text: "word ".repeat(60) + "end" };
    const all = text(composerLines(composing, 40));
    expect(all.length).toBeGreaterThan(3);
    expect(text(composerLines(composing, 40, 3))).toEqual(all.slice(-3));
    expect(composerRows(composing, 40, 3)).toBe(4);
  });

  it("prompts for what r does with the item, and d's reason", () => {
    const purposes = rows.map((row) => `${row.what}:${replyPurpose(row)}`);
    expect(purposes).toEqual([
      "approval:message",
      "question:answer",
      "message:reply",
      "message:reply",
      "budget:message",
      "failure:message",
    ]);
    const prompt = (purpose: Parameters<typeof composerLines>[0]["purpose"]) =>
      text(composerLines({ row: lead, purpose, text: "" }, 80));
    expect(prompt("reply")).toEqual([" reply to lead › █"]);
    expect(prompt("answer")).toEqual([" answer lead › █"]);
    expect(prompt("message")).toEqual([" message lead › █"]);
    expect(prompt("deny")).toEqual([" deny lead because › █"]);
  });

  it("wraps under its prompt, the cursor after the text, at every width", () => {
    const composing = {
      row: lead,
      purpose: "reply" as const,
      text: "Merged. Retry band-dots now, and settle the reviewer when it's done. ",
    };
    expect(text(composerLines(composing, 50))).toEqual([
      " reply to lead › Merged. Retry band-dots now, and",
      "                 settle the reviewer when it's",
      "                 done. █",
    ]);
    for (let width = 1; width <= 140; width++) {
      const lines = composerLines(composing, width);
      for (const line of lines) expect(cells(line), `${width}`).toBeLessThanOrEqual(width);
      expect(text(lines).at(-1)!.endsWith("█"), `${width}`).toBe(true);
      expect(composerRows(composing, width)).toBe(lines.length + 1);
    }
    expect(composerRows(null, 80)).toBe(0);
  });

  it("wraps a word too wide for a line whole, so what shows is what is sent", () => {
    const word = "x".repeat(100);
    const lines = text(composerLines({ row: lead, purpose: "reply", text: `See ${word} ok` }, 48));
    expect(lines.join("").replace(/[ █]/g, "")).toBe(`replytolead›See${word}ok`);
    expect(lines.join("")).not.toContain("…");
    for (const line of lines) expect(cells(line)).toBeLessThanOrEqual(48);
  });

  it("puts the cursor on a line of its own when the last is full", () => {
    // 1 + "reply to lead ›" + 1 + "abcd" = 21 cells: the room at 22 columns.
    expect(text(composerLines({ row: lead, purpose: "reply", text: "abcd" }, 22))).toEqual([
      " reply to lead › abcd█",
    ]);
    // A space typed after it leaves no room for the cursor on that line.
    expect(text(composerLines({ row: lead, purpose: "reply", text: "abcd " }, 22))).toEqual([
      " reply to lead › abcd",
      "             █",
    ]);
    // Narrow, the text hangs less deep, so a word keeps room beside the prompt's width.
    expect(text(composerLines({ row: lead, purpose: "reply", text: "abcde" }, 22))).toEqual([
      " reply to lead ›",
      "             abcde█",
    ]);
  });

  it("adds pasted text, a line break as a space", () => {
    expect(withTyped("Merged.", "\nRetry it.")).toBe("Merged. Retry it.");
  });

  it("adds typed and pasted text, drops a character on Backspace, and ignores other keys", () => {
    expect(edited("Mer", "g", key())).toBe("Merg");
    expect(edited("", "Line one\r\nline two\ttab", key())).toBe("Line one line two tab");
    expect(edited("Merg", "", key({ backspace: true }))).toBe("Mer");
    expect(edited("ok 👍🏽", "", key({ delete: true }))).toBe("ok ");
    expect(edited("", "", key({ backspace: true }))).toBe("");
    for (const fields of [
      { upArrow: true },
      { leftArrow: true },
      { tab: true },
      { ctrl: true },
      { meta: true },
    ]) {
      expect(edited("same", "x", key(fields)), JSON.stringify(fields)).toBe("same");
    }
    expect(edited("a", "\u0007b", key())).toBe("ab");
  });

  it("sends only text, but a denial with no reason", () => {
    expect(sendable({ row: lead, purpose: "reply", text: "  " })).toBe(false);
    expect(sendable({ row: lead, purpose: "reply", text: "Hi." })).toBe(true);
    expect(sendable({ row: lead, purpose: "deny", text: "" })).toBe(true);
  });
});
