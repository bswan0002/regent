/**
 * The TUI's footer section: one line of key hints for the selected row, fitted to the width by the
 * spec's ladder (`docs/research/tui-redesign.md`, Fitting the footer), as Zellij's status bar
 * tries whole strips before dropping any (`first_line.rs`). `? help` is pinned at the right edge
 * first; then the hints try full labels, short labels, short labels with the lowest priorities
 * dropped while above 1, and keys alone. A hint is placed or dropped whole: the footer never
 * prints `…`.
 */
import { createElement as h, type ReactElement } from "react";
import type { Hint } from "./bindings.ts";
import { cells, clipLine, type Line, seg, TextLine } from "./line.ts";

/** The footer's rule, then its line of hints. */
export const FOOTER_LINES = 2;

/** Hints are this far apart, and keys alone one space apart. */
const GAP = "  ";

/** The way to the keys, which Chat's last row ends in too (#885). */
export const HELP_HINT: Line = [seg("?", "accent", true), seg(" help", "muted")];

const HELP: Line = [...HELP_HINT, seg(" ")];

type Form = "full" | "short" | "keys";

const hintSegs = (hints: ReadonlyArray<Hint>, form: Form): Line =>
  hints.flatMap((hint, at) => [
    ...(at === 0 ? [] : [seg(form === "keys" ? " " : GAP)]),
    seg(hint.key, hint.keyRole ?? "accent", true),
    ...(form === "keys"
      ? []
      : [seg(` ${form === "short" ? (hint.short ?? hint.label) : hint.label}`, "muted")]),
  ]);

/** The hints without the one dropped next: the lowest priority, the rightmost of equals. */
const withoutLowest = (hints: ReadonlyArray<Hint>) => {
  const drop = hints.reduce((low, hint) => (hint.priority >= low.priority ? hint : low));
  return hints.filter((hint) => hint !== drop);
};

/** One space, the hints, then `? help` and one space flush right: exactly `width` cells. */
const justify = (hints: Line, width: number): Line => {
  const room = width - 1 - cells(hints) - cells(HELP);
  return clipLine([seg(" "), ...hints, seg(" ".repeat(Math.max(0, room))), ...HELP], width);
};

/** The footer line for `hints` at `width` cells. */
export const fitHints = (hints: ReadonlyArray<Hint>, width: number): Line => {
  // One space at the left edge, and at least a gap before `? help`.
  const room = width - 1 - cells(HELP) - cells(GAP);
  const full = hintSegs(hints, "full");
  if (cells(full) <= room) return justify(full, width);
  let kept = [...hints];
  while (kept.length > 0) {
    const short = hintSegs(kept, "short");
    if (cells(short) <= room) return justify(short, width);
    if (kept.every((hint) => hint.priority <= 1)) break;
    kept = withoutLowest(kept);
  }
  // Keep the Chat destination and the way back legible even in a narrow sidebar.
  if (kept.some((hint) => hint.key === "⏎" && hint.label === "chat")) {
    while (kept.length > 0) {
      const compact = hintSegs(kept, "short");
      if (cells(compact) <= room) return justify(compact, width);
      kept = withoutLowest(kept);
    }
    return justify([seg("⏎", "accent", true), seg(" chat", "muted")], width);
  }
  // Past the spec's ladder: drop keys too rather than cut one, lowest priority first.
  while (kept.length > 0 && cells(hintSegs(kept, "keys")) > room) kept = withoutLowest(kept);
  return justify(hintSegs(kept, "keys"), width);
};

/** The footer line: `hints` fitted to `columns`. */
export const Footer = ({
  hints,
  columns,
}: {
  readonly hints: ReadonlyArray<Hint>;
  readonly columns: number;
}): ReactElement => h(TextLine, { line: fitHints(hints, columns), width: columns });
