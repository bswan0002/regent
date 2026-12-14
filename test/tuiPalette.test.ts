/**
 * The user's palette (#880), as the terminal gets it: which escape each part of a Chat, the Fleet
 * and the Inbox is drawn with, with a palette and without one.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import type { ChatSource } from "../src/tui/chatSource.ts";
import { type Theme, themeFor } from "../src/tui/theme.ts";
import { KEYS, QUIET_CHAT, renderTui } from "./tuiRender.ts";
import { INBOX_SAMPLE, sampleInbox, thread } from "./tuiSample.ts";

// Set before chalk reads it at import, so this file's Ink draws colours.
vi.hoisted(() => {
  process.env["FORCE_COLOR"] = "3";
});

const PALETTE = {
  accent: "#010101",
  speaker: "#020202",
  heading: "#030303",
  code: "#040404",
  link: "#050505",
  list: "#060606",
  info: "#070707",
  muted: "#080808",
  selection: "#090909",
  hover: "#0a0a0a",
} as const;
const custom = themeFor(PALETTE);

const fg = (n: number) => `\u001B[38;2;${n};${n};${n}m`;
const bg = (n: number) => `\u001B[48;2;${n};${n};${n}m`;

/** The escapes in force where `text` starts, since the last time all were closed. */
const styleOf = (frame: string, text: string) => {
  const at = frame.indexOf(text);
  if (at < 0) throw new Error(`No ${text} in:\n${frame}`);
  let open: string[] = [];
  for (const [code] of frame.slice(0, at).matchAll(/\u001B\[[0-9;]*m/g)) {
    const n = code.slice(2, -1);
    if (n === "39") open = open.filter((c) => !/\[(3[0-8]|9\d)/.test(c));
    else if (n === "49") open = open.filter((c) => !/\[(4[0-8]|10\d)/.test(c));
    else if (n === "22") open = open.filter((c) => !/\[[12]m/.test(c));
    else if (n === "24") open = open.filter((c) => c !== "\u001B[4m");
    else if (n === "27") open = open.filter((c) => c !== "\u001B[7m");
    else open.push(code);
  }
  return open.join("");
};

/** The barred line that names a sender, not the title that can hold the same word. */
const senderLine = (frame: string, label: string) => {
  const line = frame.split("\n").find((line) => line.includes("┃") && line.includes(label));
  if (!line) throw new Error(`No sender ${label} in:\n${frame}`);
  return line;
};

const REPORT = [
  "## Findings",
  "- Fix `inline()` per [the docs](https://example.com/docs)",
  "",
  "| Path | State |",
  "|---|---|",
  "| `table.ts` | open |",
].join("\n");

/** A Chat with a prompt, a tool call, a Reply, and Messages from an agent, the human and Regent. */
const transcript: ChatSource = {
  ...QUIET_CHAT,
  follow: (_, emit) => {
    emit({
      type: "recorded",
      session: "one",
      previousSession: false,
      items: [
        { id: "p", at: 1, kind: "user", text: "Please review" },
        { id: "t", at: 2, kind: "tool", text: "Read file", status: "done" },
        { id: "a", at: 3, kind: "assistant", text: REPORT },
        { id: "m", at: 4, kind: "message", author: "reviewer", text: "See `peer.ts`" },
        { id: "h", at: 5, kind: "message", author: "human", text: "Typed here" },
        { id: "r", at: 6, kind: "message", author: "regent", text: "exit 0" },
      ],
    });
    emit({ type: "native", session: "one", items: [] });
    return {
      page: () => Promise.reject(new Error("unused")),
      receipts: () => Promise.resolve([]),
      stop: () => {},
    };
  },
};

const openChat = (theme?: Theme) =>
  Effect.gen(function* () {
    const tui = yield* renderTui(100, 40, { chat: transcript, ...(theme ? { theme } : {}) });
    yield* tui.emit({ loaded: true, threads: [thread("worker")], attention: [] });
    yield* tui.press(KEYS.enter);
    yield* tui.renders("the transcript", () => tui.raw().includes("peer.ts"));
    return tui.raw();
  });

describe("a custom palette", () => {
  it.effect("gives each part of a Chat its own colour", () =>
    Effect.gen(function* () {
      const frame = yield* openChat(custom);
      expect(styleOf(frame, "Findings")).toContain(fg(3));
      expect(styleOf(frame, "inline()")).toContain(fg(4));
      expect(styleOf(frame, "table.ts")).toContain(fg(4));
      expect(styleOf(frame, "peer.ts")).toContain(fg(4));
      expect(styleOf(frame, "•")).toContain(fg(6));
      expect(styleOf(frame, "Prompt")).toContain(fg(2));
      expect(styleOf(frame, "reviewer")).toContain(fg(2));
      expect(styleOf(frame, "Read file")).toContain(fg(8));
      expect(styleOf(frame, "Please review")).toBe("");
      const link = styleOf(frame, "the docs");
      expect(link).toContain(fg(5));
      expect(link).toContain("\u001B[4m");
      expect(styleOf(frame, "‹ Fleet")).toContain(fg(1));
      expect(styleOf(frame, "› ")).toContain(fg(1));
      expect(styleOf(frame, "commands")).toContain(fg(8));
    }).pipe(Effect.scoped),
  );

  it.effect("tells the human from other agents, with `speaker` for either one left out", () =>
    Effect.gen(function* () {
      const human = "#0b0b0b";
      const agent = "#0c0c0c";
      const speaker = "#020202";
      // What the human's label and bar get, then another agent's. Null is the terminal's own.
      const cases = [
        [{ human, agent }, fg(11), fg(12)],
        [{ human }, fg(11), null],
        [{ agent }, null, fg(12)],
        [{ speaker, human }, fg(11), fg(2)],
        [{ agent, speaker }, fg(2), fg(12)],
        [{ human, agent, speaker }, fg(11), fg(12)],
        [{ speaker, agent, human }, fg(11), fg(12)],
      ] as const;
      for (const [colors, ofHuman, ofAgent] of cases) {
        const frame = yield* openChat(themeFor(colors));
        const senders = [
          ["Prompt", ofHuman ?? "\u001B[96m"],
          ["You", ofHuman ?? "\u001B[96m"],
          ["reviewer", ofAgent ?? "\u001B[94m"],
          ["regent", "\u001B[90m"],
        ] as const;
        for (const [label, colour] of senders) {
          const line = senderLine(frame, label);
          expect(styleOf(line, label)).toContain(colour);
          expect(styleOf(line, "┃")).toBe(colour);
        }
        // What was said keeps the terminal's foreground, and Markdown its own colours.
        for (const said of ["Please review", "Typed here", "See ", "exit 0", "Findings"])
          expect(styleOf(frame, said)).not.toMatch(/\[(3[0-8]|9\d)/);
        expect(styleOf(frame, "peer.ts")).toContain("\u001B[96m");
        expect(styleOf(frame, "Read file")).toContain("\u001B[90m");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("colours navigation, metadata and the selection of the Fleet and Inbox alike", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(100, 30, { inbox: sampleInbox().source, theme: custom });
      yield* tui.emit(INBOX_SAMPLE);
      for (const view of ["Fleet", "Inbox"]) {
        if (view === "Inbox") {
          yield* tui.press("i");
          yield* tui.renders("the Inbox", () => tui.lines().join("\n").includes("Problems"));
        }
        const frame = tui.raw();
        expect(styleOf(frame, "Regent")).toContain(fg(1));
        const bar = styleOf(frame, "▌");
        expect(bar).toContain(fg(1));
        expect(bar).toContain(bg(9));
        // No part falls back to the colours the palette replaces.
        for (const stock of ["\u001B[94m", "\u001B[96m", "\u001B[90m"])
          expect(frame).not.toContain(stock);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the terminal's colours without one, and for each unset key", () =>
    Effect.gen(function* () {
      const stock = yield* openChat();
      expect(stock).not.toContain("\u001B[38;2;");
      expect(styleOf(stock, "inline()")).toContain("\u001B[96m");
      expect(styleOf(stock, "the docs")).toContain("\u001B[94m");
      const partial = yield* openChat(themeFor({ code: "#040404" }));
      expect(partial.replaceAll(fg(4), "\u001B[96m")).toBe(stock);
    }).pipe(Effect.scoped),
  );
});
