/**
 * The TUI's theme (spec `docs/research/tui-redesign.md`, Theme): the only TUI module that names a
 * colour. The values are what the TUI drew before the redesign, because #542 changes nothing on
 * screen; the redesigned sections switch to the spec's:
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

export interface RoleStyle {
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly dimColor?: boolean;
  readonly inverse?: boolean;
}

export const theme: Readonly<Record<Role, RoleStyle>> = {
  accent: { color: "blue" },
  text: {},
  muted: { color: "gray" },
  faint: { dimColor: true },
  ok: { color: "green" },
  info: { color: "cyan" },
  warn: { color: "yellow" },
  err: { color: "red" },
  selection: { inverse: true },
};
