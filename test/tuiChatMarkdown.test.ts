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
    expect(chatMarkdown("a\n\n\nb", 40, "prompt").map(shown)).toEqual(["a", "", "", "b"]);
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
    expect(rows[2]!.line).toContainEqual(expect.objectContaining({ role: "code", text: "vp" }));
    expect(rows[3]!.line).toContainEqual(expect.objectContaining({ italic: true, text: "Nested" }));
  });

  it("preserves filenames, escaped punctuation and code nested in emphasis", () => {
    const source = "Check **`src/index.ts`** and \\*escaped\\* or snake_case_files.";
    const [row] = chatMarkdown(source, 80);
    expect(shown(row!)).toBe("Check src/index.ts and *escaped* or snake_case_files.");
    expect(row!.line).toContainEqual(
      expect.objectContaining({ bold: true, text: "src/index.ts", role: "code" }),
    );
  });

  it("sets a heading apart with space and weight, without copying the added row", () => {
    const text =
      "# Report\nIntro\n## Findings\n\n### `a.ts`\n| A | B |\n|---|---|\n| 1 | 2 |\n# End";
    for (const width of [4, 20, 80]) {
      const rows = chatMarkdown(text, width);
      const offsets = rows.map((row) => row.offset);
      expect(offsets).toEqual([...new Set(offsets)].sort((a, b) => a - b));
    }
    const rows = chatMarkdown(text, 80);
    const at = (title: string) => rows.findIndex(({ line }) => line[0]?.text === title);
    expect(rows[0]!.line).toEqual([
      { text: "Report", role: "heading", bold: true, underline: true },
    ]);
    expect(rows[at("Findings")]!.line[0]).toMatchObject({ bold: true, underline: true });
    expect(rows[at("a.ts")]!.line).toEqual([{ text: "a.ts", role: "code", bold: true }]);
    for (const title of ["Findings", "a.ts", "End"]) {
      expect(rows[at(title) - 1]!.line).toEqual([]);
      expect(rows[at(title) - 2]!.line).not.toEqual([]);
    }
    expect(rows[at("Findings") - 1]!.decoration).toBe("spacer");
    const space = (width: number) =>
      chatMarkdown("Some words that wrap\n# End", width).find((row) => row.decoration)!.offset;
    expect(space(6)).toBe(space(80));
    expect(rows[at("a.ts") - 1]!.decoration).toBeUndefined();
  });

  it("keeps code literal and indented through partial and closed fences", () => {
    const start = "```ts\n\tconst x = `*`;\n\n **a**";
    const rows = chatMarkdown(start, 40);
    expect(rows.map(shown)).toEqual(["│ ts", "│     const x = `*`;", "│ ", "│  **a**"]);
    expect(chatMarkdown(start + "\n```\n# End", 40)).toEqual([
      ...rows,
      expect.objectContaining({ line: [], decoration: "spacer" }),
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

  it("borders a table that fits, aligned by terminal cell around emoji and wide text", () => {
    const source = "| Item | Score |\n| :--- | ---: |\n| **A** ✅ | 100 |\n| 中 👩‍🚀 | 9 |\nEnd";
    const rows = chatMarkdown(source, 48);
    expect(rows.map(shown)).toEqual([
      "┌───────┬───────┐",
      "│ Item  │ Score │",
      "├───────┼───────┤",
      "│ A ✅  │ 100   │",
      "│ 中 👩‍🚀 │ 9     │",
      "└───────┴───────┘",
      "End",
    ]);
    expect(new Set(rows.slice(0, -1).map((row) => cells(row.line)))).toEqual(new Set([17]));
    expect(rows[1]!.line).toContainEqual(expect.objectContaining({ text: "Item", bold: true }));
  });

  it("wraps inside each cell, keeping every reviewer's words in their own column", () => {
    const rows = chatMarkdown(
      "| Reviewer | Verdict |\n|---|---|\n| Standards reviewer | Two **blocking** findings |\n| Spec | Clean |",
      34,
    );
    expect(rows.map(shown)).toEqual([
      "┌────────────────┬───────────────┐",
      "│ Reviewer       │ Verdict       │",
      "├────────────────┼───────────────┤",
      "│ Standards      │ Two blocking  │",
      "│ reviewer       │ findings      │",
      "├────────────────┼───────────────┤",
      "│ Spec           │ Clean         │",
      "└────────────────┴───────────────┘",
    ]);
  });

  it("keeps a path whole while another column can wrap instead", () => {
    const source =
      "| Where | Why |\n|---|---|\n| `src/tui/chatMarkdown.ts` | Several words that can wrap |";
    expect(chatMarkdown(source, 46).map(shown).join("\n")).toContain("│ src/tui/chatMarkdown.ts │");
    expect(chatMarkdown(source, 32).map(shown)[3]).toMatch(/^│ src\/tui\/chatMa/);
  });

  it("labels each value when the columns cannot stand side by side", () => {
    const source =
      "| Reviewer | File | Finding |\n|---|---|---|\n| Spec ⚠️ | `src/tui/chatMarkdown.ts:42` | Loses a value |\n| Standards | — | |";
    const rows = chatMarkdown(source, 24);
    expect(rows.map(shown)).toEqual([
      "Reviewer: Spec ⚠️",
      "File:",
      "src/tui/chatMarkdown.ts:",
      "42",
      "Finding: Loses a value",
      "",
      "Reviewer: Standards",
      "File: —",
      "Finding:",
    ]);
    for (const width of [1, 2, 5, 11, 24, 40, 79]) {
      const narrow = chatMarkdown(source, width);
      expect(narrow.every((row) => cells(row.line) <= width)).toBe(true);
      if (width > 1) {
        const text = narrow
          .map(shown)
          .join("")
          .replace(/[\s─│┌┐└┘├┤┬┴┼]/g, "");
        for (const value of ["⚠️", "Loses"]) expect(text).toContain(value);
      }
    }
  });

  it("keeps an unescaped pipe in code inside its own column", () => {
    expect(
      chatMarkdown("| cmd | status |\n|---|---|\n| `cat x | sort` | ok |", 40).map(shown)[3],
    ).toBe("│ cat x | sort │ ok     │");
  });

  it("keeps code literal in a fence that opens on a list marker", () => {
    const rows = chatMarkdown("- ```sh\n  echo **hello**\n  ```\n- **next**", 40);
    expect(rows.map(shown)).toEqual(["• ", "│ sh", "│ echo **hello**", "• next"]);
    expect(rows.map((row) => row.offset)).toEqual([0, 5, 10, 31]);
  });

  it("shows a link once, whatever markers its address holds", () => {
    const rows = chatMarkdown("<https://example.org/?q=*foo*>\nnext", 12);
    expect(rows.map(shown).join("")).toBe("https://example.org/?q=*foo*next");
    expect(rows.at(-1)!.offset).toBe(31);
  });

  it("keeps ragged rows and piped code, and ends a table at the next block", () => {
    const rows = chatMarkdown(
      "a | b\n--|--\n`x \\| y` | 1\nshort |\np | q | r\n- c | d\n\n| only |\n| --- |\n| one |",
      40,
    ).map(shown);
    expect(rows).toEqual([
      "┌───────┬───────┐",
      "│ a     │ b     │",
      "├───────┼───────┤",
      "│ x | y │ 1     │",
      "│ short │       │",
      "│ p     │ q | r │",
      "└───────┴───────┘",
      "• c | d",
      "",
      "┌──────┐",
      "│ only │",
      "├──────┤",
      "│ one  │",
      "└──────┘",
    ]);
  });

  it("gives every table row its own anchor at any width, without moving the text after it", () => {
    const source =
      "Intro\n| R | Finding |\n|---|---|\n" +
      "| A reviewer | Several words that wrap over a few lines |\n".repeat(4) +
      "After";
    for (const width of [2, 9, 20, 33, 60, 120]) {
      const offsets = chatMarkdown(source, width).map((row) => row.offset);
      expect(offsets).toEqual([...new Set(offsets)].sort((a, b) => a - b));
      expect(offsets).toContain(source.length - "After".length);
    }
  });

  it("draws a closed table for every streamed prefix of its rows", () => {
    const source = "| Name | Note |\n|---|---|\n| one | first |\n| two | later |";
    const header = source.indexOf("| one") - 1;
    let last = 0;
    for (let end = header; end <= source.length; end++) {
      const rows = chatMarkdown(source.slice(0, end).trimEnd(), 60).map(shown);
      expect(rows[0]).toMatch(/^┌─+┬─+┐$/);
      expect(rows.at(-1)).toMatch(/^└─+┴─+┘$/);
      expect(rows.join("")).not.toContain("---");
      expect(rows.length).toBeGreaterThanOrEqual(last);
      last = rows.length;
    }
  });

  it("lays out a huge sparse table in bounded space", () => {
    const sparse = (count: number, rows: number) =>
      "|h".repeat(count) + "|\n" + "|-".repeat(count) + "|\n" + "|x|\n".repeat(rows);
    const label = "| " + "L".repeat(12000) + " | b |\n|-|-|\n" + "|1|2|\n".repeat(3000);
    for (const source of [sparse(6000, 2000), sparse(255, 8000), sparse(200, 400), label]) {
      const rows = chatMarkdown(source, 40);
      const size = rows.reduce((n, row) => n + shown(row).length, 0);
      expect(size).toBeLessThan(source.length * 12);
      expect(rows.length).toBeLessThan(source.length);
      expect(rows.every((row) => cells(row.line) <= 40)).toBe(true);
    }
  });

  it("styles markup across hard-wrapped lines, keeping each line's own anchor", () => {
    const source = "Found **two blocking\nfindings** in `src/tui/\nChat.ts`.\n- *one\n  item* here";
    const rows = chatMarkdown(source, 60);
    expect(rows.map(shown)).toEqual([
      "Found two blocking",
      "findings in src/tui/",
      "Chat.ts.",
      "• one",
      "  item here",
    ]);
    expect(rows[1]!.line[0]).toMatchObject({ text: "findings", bold: true });
    expect(rows[2]!.line[0]).toMatchObject({ text: "Chat.ts", role: "code" });
    expect(rows.map((row) => row.offset)).toEqual([0, 21, 45, 55, 62]);
    expect(chatMarkdown("**open\n\nclosed**", 60).map(shown)).toEqual(["**open", "", "closed**"]);
  });

  it("drops the markers of nested and punctuated spans", () => {
    for (const [source, expected] of [
      ["**bold with *nested* and `src/*.ts`**", "bold with nested and src/*.ts"],
      ["***both*** and *a **b** c*", "both and a b c"],
      ["**Use `**` twice** _in `a_b` here_", "Use ** twice in a_b here"],
      ["`` `quoted` `` 1\\. \\# \\~", "`quoted` 1. # ~"],
      ["## Title ##", "Title"],
      ["[`src/a.ts`](https://example.test/a)", "src/a.ts"],
      ["[`src/a.ts`](src/a.ts#L4)", "src/a.ts (src/a.ts#L4)"],
    ] as const)
      expect(chatMarkdown(source, 80).map(shown)).toEqual([expected]);
  });

  it("leaves paths, globs, sums and identifiers as they were written", () => {
    for (const source of [
      "src/**/*.ts and test/**/*.ts",
      "src/*.ts, test/*.ts",
      "Review **/*.ts and src/**",
      "*.ts,*.js",
      "src/__tests__/a.ts and src/__init__.py",
      "__tests__/one.ts __init__.py",
      "2*3*4 and 2 * 3 * 4 and foo* bar*",
      "some_snake_case and _private",
      "https://example.test/?q=_a_&b=*",
      "C:\\Users\\ben",
    ])
      expect(chatMarkdown(source, 80).map(shown)).toEqual([source]);
  });

  it("draws a rule, and the blocks inside a quote or a list", () => {
    const source =
      "---\n> **Note**\n> - one\n> ```sh\n> vp  run\n> ```\n1. First\n\n    ```ts\n    if (a) {\n      b();\n    ```\n\n   Then more words";
    const rows = chatMarkdown(source, 16);
    expect(rows.map(shown)).toEqual([
      "────────────────",
      "│ Note",
      "│ • one",
      "│ │ sh",
      "│ │ vp  run",
      "1. First",
      "",
      "│ ts",
      "│ if (a) {",
      "│   b();",
      "",
      "   Then more",
      "   words",
    ]);
    const offsets = rows.map((row) => row.offset);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  });

  it("keeps a list marker and every wrapped row inside a pane too narrow to hang it", () => {
    const rows = chatMarkdown("12. abcdef", 4);
    expect(rows.every((row) => cells(row.line) <= 4)).toBe(true);
    expect(rows.map(shown).join("")).toBe("12.abcdef");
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
    expect(chatMarkdown(source, 16, "prompt").map(shown)).toEqual(["**plain**", "    OK", "here"]);
    expect(chatMarkdown("**almost `done", 20).map(shown)).toEqual(["**almost `done"]);
    expect(safeChatText("\u001bPpayload\u001b\\hello\u009b?25h!\u001b]unfinished")).toBe("hello!");
  });

  it("does bounded work on huge words and unmatched markup down to a single cell", () => {
    const padded = chatMarkdown("` " + "x".repeat(100_000) + "`", 80);
    expect(padded.map(shown).join("").trim().length).toBe(100_000);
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
