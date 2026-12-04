/**
 * The TUI's theme (spec `docs/research/tui-redesign.md`, Theme): named roles, each one Ink style.
 * Sections name a role, never a colour, so restyling the TUI is a change to this table alone.
 *
 * The values are what the TUI drew before the redesign (#542 changes nothing on screen). The
 * spec's values, which follow the terminal's bright ANSI colours and tint the selection, arrive
 * with the redesigned sections:
 *
 * | Role      | Now               | Spec                 |
 * | --------- | ----------------- | -------------------- |
 * | accent    | `blue`            | `blueBright`         |
 * | muted     | `gray`            | `gray`               |
 * | faint     | dim               | `gray` + dim         |
 * | ok        | `green`           | `greenBright`        |
 * | info      | `cyan`            | `cyanBright`         |
 * | warn      | `yellow`          | `yellowBright`       |
 * | err       | `red`             | `redBright`          |
 * | selection | inverse video     | `#2c313a` background |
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

/** The Ink `Text` props a role sets. */
export interface RoleStyle {
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly dimColor?: boolean;
  readonly inverse?: boolean;
}

export const theme: Readonly<Record<Role, RoleStyle>> = {
  /** `regent`, the selection bar, keys in hints, project headings. */
  accent: { color: "blue" },
  /** Thread names; the detail pane's text. */
  text: {},
  /** Request text in rows, hint labels, harness, ages. */
  muted: { color: "gray" },
  /** Guides, rules, settled rows, roles. */
  faint: { dimColor: true },
  /** `●` working. */
  ok: { color: "green" },
  /** `◐` waiting. */
  info: { color: "cyan" },
  /** `◌` cut-off, `!N`: attention. Nothing else uses it. */
  warn: { color: "yellow" },
  /** `■` approval, a lost Daemon: failure. Nothing else uses it. */
  err: { color: "red" },
  /** The selected row. */
  selection: { inverse: true },
};
