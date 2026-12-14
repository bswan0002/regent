/**
 * The TUI's footer section: one line of key hints for the selected row, fitted to the width by the
 * spec's ladder (`docs/research/tui-redesign.md`, Fitting the footer), as Zellij's status bar
 * tries whole strips before dropping any (`first_line.rs`). `ctrl+p commands` is pinned at the right
 * edge first; then the hints try full labels, short labels, short labels with the lowest priorities
 * dropped while above 1, and keys alone. A hint is placed or dropped whole: the footer never
 * prints `…`.
 */
import { createElement as h, type ReactElement } from "react";
import { type Hint, PALETTE } from "./bindings.ts";
import { cells, clipLine, type Line, seg, TextLine } from "./line.ts";

/** The footer's rule, then its line of hints. */
export const FOOTER_LINES = 2;

/** Hints are this far apart, and keys alone one space apart. */
const GAP = "  ";

/** The way to every Thread and command, which Chat's last row ends in too (#897). */
export const PALETTE_HINT: Line = [seg(PALETTE.hint, "text"), seg(` ${PALETTE.label}`, "muted")];
/** The hint where its label would push out what the keys beside it do. */
export const PALETTE_KEY: Line = PALETTE_HINT.slice(0, 1);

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

/** The cells beside a pinned hint: a space at each edge, and at least a gap before it. */
const roomBeside = (pin: Line, width: number) => width - 2 - cells(pin) - cells(GAP);

/**
 * The palette's hint, whole unless that leaves no room for the labels that matter most. Nothing
 * with the reminders off.
 */
const pinFor = (hints: ReadonlyArray<Hint>, width: number, reminders: boolean): Line => {
  if (!reminders) return [];
  const first = hintSegs(
    hints.filter((hint) => hint.priority <= 1),
    "short",
  );
  return cells(first) <= roomBeside(PALETTE_HINT, width) ? PALETTE_HINT : PALETTE_KEY;
};

/** The palette's hint by its 0-based cells, where a click opens the palette. */
export const paletteHintAt = (hints: ReadonlyArray<Hint>, width: number, reminders = true) => ({
  start: Math.max(0, width - 1 - cells(pinFor(hints, width, reminders))),
  end: width - 1,
});

/** The footer line for `hints` at `width` cells. */
export const fitHints = (hints: ReadonlyArray<Hint>, width: number, reminders = true): Line => {
  const pin = pinFor(hints, width, reminders);
  const room = reminders ? roomBeside(pin, width) : width - 2;
  /** One space, the hints, then the palette's hint and one space flush right: `width` cells. */
  const justify = (fitted: Line): Line => {
    const gap = Math.max(0, width - 2 - cells(fitted) - cells(pin));
    return clipLine([seg(" "), ...fitted, seg(" ".repeat(gap)), ...pin, seg(" ")], width);
  };
  const full = hintSegs(hints, "full");
  if (cells(full) <= room) return justify(full);
  let kept = [...hints];
  while (kept.length > 0) {
    const short = hintSegs(kept, "short");
    if (cells(short) <= room) return justify(short);
    if (kept.every((hint) => hint.priority <= 1)) break;
    kept = withoutLowest(kept);
  }
  // Keep the Chat destination and the way back legible even in a narrow sidebar.
  if (kept.some((hint) => hint.key === "⏎" && hint.label === "chat")) {
    while (kept.length > 0) {
      const compact = hintSegs(kept, "short");
      if (cells(compact) <= room) return justify(compact);
      kept = withoutLowest(kept);
    }
    return justify([seg("⏎", "accent", true), seg(" chat", "muted")]);
  }
  // Past the spec's ladder: drop keys too rather than cut one, lowest priority first.
  while (kept.length > 0 && cells(hintSegs(kept, "keys")) > room) kept = withoutLowest(kept);
  return justify(hintSegs(kept, "keys"));
};

/** The footer line: `hints` fitted to `columns`. `hovered`: the pointer is on the palette's hint. */
export const Footer = ({
  hints,
  columns,
  reminders = true,
  hovered = false,
}: {
  readonly hints: ReadonlyArray<Hint>;
  readonly columns: number;
  /** False leaves the palette's hint out. */
  readonly reminders?: boolean;
  readonly hovered?: boolean;
}): ReactElement => {
  const line = fitHints(hints, columns, reminders);
  // The pinned hint, before the last space.
  const from = line.length - 1 - pinFor(hints, columns, reminders).length;
  return h(TextLine, {
    line: hovered
      ? line.map((part, at) =>
          at >= from && at < line.length - 1 ? { ...part, tint: "hover" as const } : part,
        )
      : line,
    width: columns,
  });
};
