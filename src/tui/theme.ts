/**
 * The TUI's theme (spec `docs/research/tui-redesign.md`, Theme): the only TUI module that names a
 * colour. Each role maps to one of the terminal's 16 ANSI colours, so the TUI follows Rex's theme
 * or any terminal's; the selection tint and the fainter hover tint (#788) are the only truecolor
 * values. The composer's cursor (#548),
 * a role the spec's table leaves out, swaps the terminal's own colours, so it shows in any theme.
 */

import type { ForegroundColorName } from "chalk";

export type Role =
  | "accent"
  | "text"
  | "muted"
  | "faint"
  | "ok"
  | "info"
  | "warn"
  | "err"
  | "selection"
  | "hover"
  | "cursor"
  | "prOpen"
  | "prDraft"
  | "prMerged"
  | "prClosed";

export interface RoleStyle {
  readonly color?: ForegroundColorName;
  readonly backgroundColor?: string;
  readonly dimColor?: boolean;
  readonly inverse?: boolean;
}

export const theme: Readonly<Record<Role, RoleStyle>> = {
  accent: { color: "blueBright" },
  text: {},
  muted: { color: "gray" },
  faint: { color: "gray", dimColor: true },
  ok: { color: "greenBright" },
  info: { color: "cyanBright" },
  warn: { color: "yellowBright" },
  err: { color: "redBright" },
  selection: { backgroundColor: "#2c313a" },
  hover: { backgroundColor: "#23272e" },
  cursor: { inverse: true },
  // A pull request's state (#792), as pi's style extension colours its badge: success, muted,
  // thinkingHigh, and error.
  prOpen: { color: "greenBright" },
  prDraft: { color: "gray" },
  prMerged: { color: "magentaBright" },
  prClosed: { color: "redBright" },
};
