/**
 * The TUI's theme (spec `docs/research/tui-redesign.md`, Theme): the only TUI module that names a
 * colour. Each role maps to one of the terminal's 16 ANSI colours, so the TUI follows Rex's theme
 * or any terminal's; the selection tint and the fainter hover tint (#788) are the only truecolor
 * values. The composer's cursor (#548),
 * a role the spec's table leaves out, swaps the terminal's own colours, so it shows in any theme.
 *
 * The user's `[tui.colors]` (#880) replaces some roles. Like pi's theme, it names what a colour is
 * for, but it has no variables, backgrounds or presets: the terminal's palette covers the rest.
 */

import type { ForegroundColorName } from "chalk";
import { createContext } from "react";
import type { TuiColors } from "../config/Config.ts";

export type Role =
  | "accent"
  /** Chat's own controls, which follow `accent` in a palette. */
  | "action"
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
  | "human"
  | "agent"
  | "heading"
  | "code"
  | "link"
  | "list"
  | "prOpen"
  | "prDraft"
  | "prMerged"
  | "prClosed";

type Hex = `#${string}`;

export const isHex = (color: ForegroundColorName | Hex): color is Hex => color.startsWith("#");

export interface RoleStyle {
  readonly color?: ForegroundColorName | Hex;
  readonly backgroundColor?: string;
  readonly dimColor?: boolean;
  readonly inverse?: boolean;
}

export type Theme = Readonly<Record<Role, RoleStyle>>;

export const defaultTheme: Theme = {
  accent: { color: "blueBright" },
  action: { color: "cyanBright" },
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
  // Who sent a Message or prompt, and what an agent's Markdown holds.
  human: { color: "cyanBright" },
  agent: { color: "blueBright" },
  heading: {},
  code: { color: "cyanBright" },
  link: { color: "blueBright" },
  list: { color: "gray" },
  // A pull request's state (#792), as pi's style extension colours its badge: success, muted,
  // thinkingHigh, and error.
  prOpen: { color: "greenBright" },
  prDraft: { color: "gray" },
  prMerged: { color: "magentaBright" },
  prClosed: { color: "redBright" },
};

/** The roles each key of the palette colours. `faint` stays a dimmer `muted`. */
const FOREGROUNDS: Readonly<
  Record<Exclude<keyof TuiColors, "selection" | "hover">, ReadonlyArray<Role>>
> = {
  accent: ["accent", "action"],
  speaker: ["human", "agent"],
  heading: ["heading"],
  code: ["code"],
  link: ["link"],
  list: ["list"],
  info: ["info"],
  muted: ["muted", "faint", "prDraft"],
};

/** Tints need more than 16 colours. Without them inverse video still shows what is selected. */
const TINTLESS = { selection: { inverse: true }, hover: {} } satisfies Partial<Theme>;

export interface ColourSupport {
  /** chalk's: 0 for none, 1 for the 16 ANSI colours, 2 for 256, 3 for truecolor. */
  readonly level: number;
  /** The user set NO_COLOR, which chalk ignores. Weight, underline and inverse stay. */
  readonly noColor: boolean;
}

/** The default theme with the user's palette over it, as far as the terminal can show it. */
export const themeFor = (colors: TuiColors = {}, { level, noColor }: ColourSupport): Theme => {
  const theme: Record<Role, RoleStyle> = { ...defaultTheme };
  if (noColor) {
    for (const role of Object.keys(theme) as Role[]) {
      const { color: _, backgroundColor: __, ...style } = theme[role];
      theme[role] = style;
    }
  }
  // A hex colour rounded to one of 16 can land on the background.
  if (noColor || level < 2) return { ...theme, ...TINTLESS };
  for (const [key, roles] of Object.entries(FOREGROUNDS)) {
    const color = colors[key as keyof typeof FOREGROUNDS] as Hex | undefined;
    if (color) for (const role of roles) theme[role] = { ...theme[role], color };
  }
  for (const role of ["selection", "hover"] as const)
    if (colors[role]) theme[role] = { backgroundColor: colors[role] };
  return theme;
};

export const ThemeContext = createContext(defaultTheme);
