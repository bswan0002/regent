import { describe, expect, it } from "@effect/vitest";
import { chatMarkdown, safeChatText } from "../src/tui/chatMarkdown.ts";
import { cells, type Line } from "../src/tui/line.ts";

const shown = ({ line }: { readonly line: Line }) => line.map((part) => part.text).join("");

describe("Chat markdown", () => {
  it("keeps spaces at wrap boundaries in a literal approval", () => {
    for (const n of [1, 2, 8, 30]) {
      const line = '  "text": "12345678901234567' + " ".repeat(n) + 'z"';
      expect(chatMarkdown(line, 28, "literal").map(shown).join("")).toBe(line);
    }
  });

  it("folds blank markdown runs without moving source anchors or changing code and plain text", () => {
    const text = "a" + "\n".repeat(32766) + "b";
    const lines = chatMarkdown(text, 40);
    expect(lines.map(shown)).toEqual(["a", "", "b"]);
    expect(lines.at(-1)?.offset).toBe(text.length - 1);
    expect(chatMarkdown("a\n\n\nb", 40, true).map(shown)).toEqual(["a", "", "", "b"]);
    expect(chatMarkdown("~~~\na\n\n\nb\n~~~", 40).map(shown)).toEqual(["│ a", "│ ", "│ ", "│ b"]);
  });

  it("lays out a streamed reply with restrained headings, list markers and quotes", () => {
    const rows = chatMarkdown(
      "# Changes\n\n- **Build** with `vp`\n  - *Nested* list\n> A quote",
      40,
    );
    expect(rows.map(shown)).toEqual([
      "Changes",
      "",
      "• Build with vp",
      "  • Nested list",
      "│ A quote",
    ]);
    expect(rows[0]!.line[0]).toMatchObject({ bold: true });
    expect(rows[2]!.line).toContainEqual(expect.objectContaining({ bold: true, text: "Build" }));
    expect(rows[2]!.line).toContainEqual(expect.objectContaining({ role: "info", text: "vp" }));
    expect(rows[3]!.line).toContainEqual(expect.objectContaining({ italic: true, text: "Nested" }));
  });

  it("preserves filenames, escaped punctuation and code nested in emphasis", () => {
    const source = "Check **`src/index.ts`** and \\*escaped\\* or snake_case_files.";
    const [row] = chatMarkdown(source, 80);
    expect(shown(row!)).toBe("Check src/index.ts and *escaped* or snake_case_files.");
    expect(row!.line).toContainEqual(
      expect.objectContaining({ bold: true, text: "src/index.ts", role: "info" }),
    );
  });

  it("keeps code literal and indented through partial and closed fences", () => {
    const start = "```ts\n\tconst x = `*`;\n\n **a**";
    const rows = chatMarkdown(start, 40);
    expect(rows.map(shown)).toEqual(["│ ts", "│     const x = `*`;", "│ ", "│  **a**"]);
    expect(chatMarkdown(start + "\n```\n# End", 40)).toEqual([
      ...rows,
      expect.objectContaining({ line: [expect.objectContaining({ text: "End", bold: true })] }),
    ]);
    expect(chatMarkdown("~~~\nopen\n~~~", 40).map(shown)).toEqual(["│ open"]);
  });

  it("hangs wrapped list items and keeps wide graphemes whole", () => {
    const rows = chatMarkdown("1. Hello 👩‍🚀e\u0301\n- 文字列", 8);
    expect(rows.map(shown)).toEqual(["1. Hello", "   👩‍🚀e\u0301", "• 文字列"]);
    expect(rows.every((row) => cells(row.line) <= 8)).toBe(true);
    expect(chatMarkdown("👨‍👩‍👧‍👦👨‍👩‍👧‍👦", 2).map(shown)).toEqual(["👨‍👩‍👧‍👦", "👨‍👩‍👧‍👦"]);
  });

  it("wraps long words at stable offsets across reflow without splitting combining marks", () => {
    const source = "abc def ghi\n文e\u0301字1";
    expect(chatMarkdown(source, 4).map((row) => [row.offset, shown(row)])).toEqual([
      [0, "abc"],
      [4, "def"],
      [8, "ghi"],
      [12, "文e\u0301"],
      [15, "字1"],
    ]);
    expect(chatMarkdown(source, 8).map((row) => [row.offset, shown(row)])).toEqual([
      [0, "abc def"],
      [8, "ghi"],
      [12, "文e\u0301字1"],
    ]);
  });

  it("aligns a table where it fits, wraps without dropping data where it does not", () => {
    const source = "| Item | Score |\n| :--- | ---: |\n| **A** | 100 |\n| 中 | 9 |\nEnd";
    const wide = chatMarkdown(source, 48);
    const narrow = chatMarkdown(source, 6);
    expect(wide.map(shown)).toEqual(["Item │ Score", "A    │ 100", "中   │ 9", "End"]);
    expect(narrow.map(shown).join("")).toContain("100");
    expect(narrow.every((row) => cells(row.line) <= 6)).toBe(true);
    expect(wide.at(-1)!.offset).toEqual(narrow.at(-1)!.offset);
    expect(narrow.map((row) => row.offset)).toEqual(
      [...new Set(narrow.map((row) => row.offset))].sort((a, b) => a - b),
    );
  });

  it("links checked http(s) destinations only, never hiding an unsupported one", () => {
    const rows = chatMarkdown(
      "[site](https://example.test/a?q=3) [bad](file:///tmp) [wrong](https://me@else.test) [no](javascript:alert())",
      45,
    );
    const links = rows.flatMap(({ line }) =>
      line.flatMap((part) => (part.link ? [part.link] : [])),
    );
    expect(links).toEqual(["https://example.test/a?q=3"]);
    expect(rows.map(shown).join("")).toContain("file:///tmp");
    expect(
      chatMarkdown("[site](https://invalid.test/\u001b]52;z\u0007)", 80)
        .flatMap((row) => row.line)
        .some((part) => part.link?.includes("\u001b")),
    ).toBe(false);
  });

  it("breaks long links and paths without cutting them on the right", () => {
    const path = "https://example.test/api/日本語?id=0123456789#anchor";
    const rows = chatMarkdown("<" + path + ">", 8);
    expect(rows.map(shown).join("")).toBe(path);
    expect(
      rows.every(
        ({ line }) => cells(line) <= 8 && line.every((part) => part.link === new URL(path).href),
      ),
    ).toBe(true);
  });

  it("keeps plain text and unclosed inline markers, never interpreting terminal escapes", () => {
    const source =
      "\u001b[31m**plain**\u001b[0m\r\n\u001b]52;c;hidden\u0007\tOK\u009d8;;secret\u009c\n\u202ehere\u2066\u0000";
    expect(safeChatText(source)).toEqual("**plain**\n\tOK\nhere");
    expect(chatMarkdown(source, 16, true).map(shown)).toEqual(["**plain**", "    OK", "here"]);
    expect(chatMarkdown("**almost `done", 20).map(shown)).toEqual(["**almost `done"]);
    expect(safeChatText("\u001bPpayload\u001b\\hello\u009b?25h!\u001b]unfinished")).toBe("hello!");
  });

  it("does bounded work on huge words and unmatched markup down to a single cell", () => {
    const mixed = ">".repeat(8192) + "_x ".repeat(4096) + "[".repeat(4096) + "界".repeat(4096);
    for (const width of [2, 35, 127]) {
      const rows = chatMarkdown(mixed, width);
      expect(rows.every(({ line }) => cells(line) <= width)).toBe(true);
      expect(rows.map(shown).join("").match(/界/g)).toHaveLength(4096);
    }
    expect(chatMarkdown("界", 1).map(shown)).toEqual(["�"]);
    expect(chatMarkdown("abc", 0)).toEqual([]);
  });
});
