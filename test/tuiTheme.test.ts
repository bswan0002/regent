/**
 * The TUI's theme (#542): the theme module maps each role to an Ink style, and no other TUI module
 * names a colour, so restyling the TUI changes `theme.ts` alone.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Reads the TUI's own source files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { theme } from "../src/tui/theme.ts";

const TUI = NodePath.join(import.meta.dirname, "../src/tui");

/** Ink's style props, and the colour names chalk knows. */
const COLOUR =
  /\b(?:color|backgroundColor|dimColor|inverse)\s*:|["'`](?:black|red|green|yellow|blue|magenta|cyan|white|gray|grey)(?:Bright)?["'`]|["'`]#[0-9a-f]{3,6}["'`]/i;

describe("the TUI's theme", () => {
  it("names the spec's roles", () => {
    expect(Object.keys(theme).sort()).toEqual(
      ["accent", "err", "faint", "info", "muted", "ok", "selection", "text", "warn"].sort(),
    );
  });

  it("is the only TUI module that names a colour", () => {
    const naming = NodeFS.readdirSync(TUI)
      .filter((file) => file.endsWith(".ts") && file !== "theme.ts")
      .filter((file) => COLOUR.test(NodeFS.readFileSync(NodePath.join(TUI, file), "utf8")));
    expect(naming).toEqual([]);
  });
});
