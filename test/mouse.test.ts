/**
 * SGR mouse parsing for `regent tui` (#163), as table tests through `mouse.ts`'s parser: which
 * stdin chunks are left or right clicks, which are the pointer's motion (#788), and where.
 */
import { describe, expect, it } from "@effect/vitest";
import { MOUSE_OFF, MOUSE_ON, mouseParser } from "../src/tui/mouse.ts";

const ESC = "\u001B";

/** The presses and motion a fresh parser finds in the chunks, read in order. */
const reportsIn = (...chunks: ReadonlyArray<string>) => {
  const parser = mouseParser();
  return chunks.flatMap((chunk) => parser.push(chunk));
};

describe("mouseParser", () => {
  it.each([
    ["a left press", [`${ESC}[<0;12;5M`], [{ kind: "press", column: 12, row: 5, button: "left" }]],
    [
      "a left press with Shift, Meta, or Ctrl held",
      [`${ESC}[<4;1;2M${ESC}[<8;1;3M${ESC}[<16;1;4M`],
      [
        { kind: "press", column: 1, row: 2, button: "left" },
        { kind: "press", column: 1, row: 3, button: "left" },
        { kind: "press", column: 1, row: 4, button: "left" },
      ],
    ],
    ["a release", [`${ESC}[<0;12;5m`], []],
    ["a middle press", [`${ESC}[<1;12;5M`], []],
    [
      "a right press",
      [`${ESC}[<2;12;5M`],
      [{ kind: "press", column: 12, row: 5, button: "right" }],
    ],
    [
      "a right press with Ctrl held",
      [`${ESC}[<18;3;4M`],
      [{ kind: "press", column: 3, row: 4, button: "right" }],
    ],
    ["a right release", [`${ESC}[<2;12;5m`], []],
    ["the wheel, up and down", [`${ESC}[<64;12;5M${ESC}[<65;12;5M`], []],
    [
      "motion with the left button held",
      [`${ESC}[<32;12;5M`],
      [{ kind: "motion", column: 12, row: 5 }],
    ],
    ["motion with no button", [`${ESC}[<35;12;5M`], [{ kind: "motion", column: 12, row: 5 }]],
    ["motion with Ctrl held", [`${ESC}[<51;2;3M`], [{ kind: "motion", column: 2, row: 3 }]],
    [
      "motion split across chunks, then a press",
      [`${ESC}[<35;4`, `;6M${ESC}[<0;4;6M`],
      [
        { kind: "motion", column: 4, row: 6 },
        { kind: "press", column: 4, row: 6, button: "left" },
      ],
    ],
    ["an extra button", [`${ESC}[<128;12;5M`], []],
    [
      "keys around a press",
      [`j${ESC}[B${ESC}[<0;3;4Mq\r`],
      [{ kind: "press", column: 3, row: 4, button: "left" }],
    ],
    [
      "two presses in one chunk",
      [`${ESC}[<0;1;1M${ESC}[<0;2;2M`],
      [
        { kind: "press", column: 1, row: 1, button: "left" },
        { kind: "press", column: 2, row: 2, button: "left" },
      ],
    ],
    [
      "a press split after its escape",
      [ESC, "[<0;7;9M"],
      [{ kind: "press", column: 7, row: 9, button: "left" }],
    ],
    [
      "a press split inside its numbers",
      [`${ESC}[<0;7`, ";9", "M"],
      [{ kind: "press", column: 7, row: 9, button: "left" }],
    ],
    [
      "a press split after its last number",
      [`k${ESC}[<0;7;9`, "M"],
      [{ kind: "press", column: 7, row: 9, button: "left" }],
    ],
    ["a release split before its final byte", [`${ESC}[<0;7;9`, "m"], []],
    [
      "a lone Esc, then a press",
      [ESC, `${ESC}[<0;7;9M`],
      [{ kind: "press", column: 7, row: 9, button: "left" }],
    ],
    ["an arrow key split after its bracket", [`${ESC}[`, "A"], []],
    [
      "a malformed sequence, then a press",
      [`${ESC}[<0;x;9M${ESC}[<0;7;9M`],
      [{ kind: "press", column: 7, row: 9, button: "left" }],
    ],
  ] as const)("%s", (_, chunks, reports) => {
    expect(reportsIn(...chunks)).toEqual(reports);
  });
});

describe("Chat mouse reports", () => {
  it("distinguishes a drag from hover, handles wheels and ignores split pasted reports", () => {
    const parse = mouseParser(true);
    expect(parse.push("\x1b[<32;5;7M\x1b[<0;5;7m\x1b[<64;5;7M\x1b[<65;5;7M\x1b[20")).toEqual([
      { kind: "drag", column: 5, row: 7 },
      { kind: "release", column: 5, row: 7 },
      { kind: "wheel", direction: -1, column: 5, row: 7 },
      { kind: "wheel", direction: 1, column: 5, row: 7 },
    ]);
    expect(parse.push("0~\x1b[<0;1;1M\x1b[<64;1;1M\x1b[201")).toEqual([]);
    expect(parse.push("~\x1b[<0;1;1M")).toEqual([
      { kind: "press", button: "left", row: 1, column: 1 },
    ]);
  });
});

describe("mouse reporting", () => {
  it("turns on any-event tracking beside presses, and off again with them", () => {
    expect(MOUSE_ON).toBe(`${ESC}[?1000h${ESC}[?1003h${ESC}[?1006h`);
    expect(MOUSE_OFF).toBe(`${ESC}[?1006l${ESC}[?1003l${ESC}[?1000l`);
  });
});
