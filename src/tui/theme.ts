/**
 * The TUI's theme (spec `docs/research/tui-redesign.md`, Theme): the only TUI module that names a
 * colour. Each role maps to one of the terminal's 16 ANSI colours, so the TUI follows Rex's theme
 * or any terminal's; the selection tint is the only truecolor value.
 */

export type Role =
  | "accent"
  | "text"
  | "muted"
  | "faint"
  | "ok"
  | "info"
  | "warn"
  | "err"
  | "selection";

export interface RoleStyle {
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly dimColor?: boolean;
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
};
