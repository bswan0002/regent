/**
 * Cell-measured lines (#542): `cells`, `clipLine`, and `fitLine` measure in terminal cells, so a wide
 * glyph takes two and is kept or dropped whole.
 */
import { describe, expect, it } from "@effect/vitest";
import { cells, clipLine, fitLine, type Line, padCells, seg, wrapResult } from "../src/tui/line.ts";

const text = (line: Line) => line.map((part) => part.text).join("");

describe("cells", () => {
  it("counts a wide glyph as two cells and a narrow one as one", () => {
    expect(cells("abc")).toBe(3);
    expect(cells("日本")).toBe(4);
    expect(cells("● ◐ ○ ◌ ■ ✓ ◆ ▸ ▾ ▌ ├ └ │ ─")).toBe(27);
    expect(cells([seg("ab"), seg("日", "warn")])).toBe(4);
  });

  it("measures without ANSI escapes, which take no cells", () => {
    expect(cells("\u001B[31mred\u001B[39m")).toBe(3);
    expect(cells([seg("\u001B[1mab\u001B[22m"), seg("c")])).toBe(3);
  });
});

describe("clipLine", () => {
  it("returns a line that fits as it is", () => {
    const line = [seg("ab", "ok"), seg("cd")];
    expect(clipLine(line, 4)).toBe(line);
    expect(clipLine(line, 10)).toBe(line);
  });

  it("cuts across segments, keeping each segment's style", () => {
    expect(clipLine([seg("ab", "ok"), seg("cdef", "warn")], 4)).toEqual([
      seg("ab", "ok"),
      seg("cd", "warn"),
    ]);
  });

  it("drops a wide glyph that would straddle the edge", () => {
    expect(text(clipLine([seg("a日本")], 4))).toBe("a日");
    expect(cells(clipLine([seg("a日本")], 4))).toBe(3);
    expect(text(clipLine([seg("日本")], 1))).toBe("");
  });

  it("ends in … styled as the character before it", () => {
    expect(clipLine([seg("abcdef", "faint")], 4, { ellipsis: true })).toEqual([
      seg("abc…", "faint"),
    ]);
    // Cut at a segment's start, the mark ends the segment before.
    expect(clipLine([seg("ab"), seg("cdef", "ok")], 3, { ellipsis: true })).toEqual([seg("ab…")]);
    expect(text(clipLine([seg("日本語")], 4, { ellipsis: true }))).toBe("日…");
    expect(text(clipLine([seg("abc")], 1, { ellipsis: true }))).toBe("…");
  });

  it("cuts only visible text, keeping escape sequences whole", () => {
    expect(clipLine([seg("\u001B[31mred\u001B[39m")], 2)).toEqual([seg("\u001B[31mre\u001B[39m")]);
    expect(cells(fitLine([seg("\u001B[1mbold\u001B[22m")], 6))).toBe(6);
  });

  it("leaves nothing at a width of 0, or less", () => {
    expect(clipLine([seg("abc")], 0)).toEqual([]);
    expect(clipLine([seg("abc")], 0, { ellipsis: true })).toEqual([]);
    expect(clipLine([seg("abc")], -3)).toEqual([]);
    expect(clipLine([], 0)).toEqual([]);
  });
});

describe("wrapResult", () => {
  it("reports clipped words and missing rows, even when the original ends in an ellipsis", () => {
    expect(wrapResult([seg("東京…")], 5).clipped).toBe(false);
    expect(wrapResult([seg("東京…")], 4).clipped).toBe(true);
    expect(wrapResult([seg("vp test run")], 7, { maxLines: 1 }).clipped).toBe(true);
    expect(wrapResult([seg("vp test run")], 7, { maxLines: 2 }).clipped).toBe(false);
  });
});

describe("fitLine", () => {
  it("pads a short line to exactly the width", () => {
    expect(text(fitLine([seg("ab")], 5))).toBe("ab   ");
    expect(cells(fitLine([seg("日")], 5))).toBe(5);
  });

  it("pads the cell a dropped wide glyph leaves", () => {
    const fitted = fitLine([seg("a日本")], 4);
    expect(text(fitted)).toBe("a日 ");
    expect(cells(fitted)).toBe(4);
  });

  it("clips a long line, with … when asked", () => {
    expect(text(fitLine([seg("abcdef")], 4))).toBe("abcd");
    expect(text(fitLine([seg("abcdef")], 4, { ellipsis: true }))).toBe("abc…");
  });

  it("is empty at a width of 0", () => {
    expect(fitLine([seg("abc")], 0)).toEqual([]);
  });
});

describe("padCells", () => {
  it("pads by cells, not characters", () => {
    expect(padCells("日", 4)).toBe("日  ");
    expect(padCells("abcdef", 4)).toBe("abcdef");
  });
});
