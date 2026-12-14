/**
 * The TUI's theme (#542, #544, #792): the theme module maps each role to an Ink style, and no other TUI module
 * names a colour, so restyling the TUI changes `theme.ts` alone.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Reads the TUI's own source files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { defaultTheme } from "../src/tui/theme.ts";

const TUI = NodePath.join(import.meta.dirname, "../src/tui");

/** Ink's style props, and the colour names chalk knows. */
const COLOUR =
  /\b(?:color|backgroundColor|dimColor|inverse)\s*:|["'`](?:black|red|green|yellow|blue|magenta|cyan|white|gray|grey)(?:Bright)?["'`]|["'`]#[0-9a-f]{3,6}["'`]/i;

describe("the TUI's theme", () => {
  it("names the spec's roles", () => {
    expect(Object.keys(defaultTheme).sort()).toEqual(
      [
        "accent",
        "action",
        "agent",
        "code",
        "heading",
        "hintKey",
        "human",
        "link",
        "list",
        "cursor",
        "fresh",
        "err",
        "faint",
        "info",
        "muted",
        "ok",
        "selection",
        "hover",
        "text",
        "warn",
        "prOpen",
        "prDraft",
        "prMerged",
        "prClosed",
      ].sort(),
    );
  });

  it("maps the roles to the spec's colours, with tints for the selection and the hover, not inverse video", () => {
    expect(defaultTheme).toEqual({
      accent: { color: "blueBright" },
      fresh: { color: "magentaBright" },
      text: {},
      muted: { color: "gray" },
      faint: { color: "gray", dimColor: true },
      ok: { color: "greenBright" },
      info: { color: "cyanBright" },
      warn: { color: "yellowBright" },
      err: { color: "redBright" },
      selection: { backgroundColor: "#2c313a" },
      // Fainter than the selection's, so both can show at once (#788).
      hover: { backgroundColor: "#23272e" },
      cursor: { inverse: true },
      // Split from info, accent, text and muted for a palette (#880), in the same colours.
      action: { color: "cyanBright" },
      hintKey: { color: "gray" },
      human: { color: "cyanBright" },
      agent: { color: "blueBright" },
      heading: {},
      code: { color: "cyanBright" },
      link: { color: "blueBright" },
      list: { color: "gray" },
      // A pull request's states (#792), as pi colours them: success, muted, purple, and error.
      prOpen: { color: "greenBright" },
      prDraft: { color: "gray" },
      prMerged: { color: "magentaBright" },
      prClosed: { color: "redBright" },
    });
  });

  it("is the only TUI module that names a colour", () => {
    const naming = NodeFS.readdirSync(TUI)
      .filter((file) => file.endsWith(".ts") && file !== "theme.ts")
      .filter((file) => COLOUR.test(NodeFS.readFileSync(NodePath.join(TUI, file), "utf8")));
    expect(naming).toEqual([]);
  });
});
