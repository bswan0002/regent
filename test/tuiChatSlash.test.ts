/** Regent's own commands behind a leading `/` in Chat's composer (#899), as a user sees them. */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DEFAULT_SETTINGS } from "../src/config/Config.ts";
import type { ChatSource, Submission } from "../src/tui/chatSource.ts";
import type { FleetState } from "../src/tui/fleetModel.ts";
import { ok } from "../src/tui/statusLine.ts";
import { KEYS, renderTui } from "./tuiRender.ts";
import { INBOX_SAMPLE, sampleInbox, thread } from "./tuiSample.ts";

const ESC = "\u001B";
/** Escape that no later key can be read as part of. */
const KITTY_ESC = "\u001B[27u";
/** Keys that stay apart from what else is in the same read. */
const KITTY_TAB = "\u001B[9u";
const KITTY_ENTER = "\u001B[13u";
const CTRL_P = "\u0010";
const CTRL_U = "\u0015";
const CTRL_Z = "\u001A";
const BACKSPACE = "\u007F";
const paste = (text: string) => `\u001B[200~${text}\u001B[201~`;

const FLEET: FleetState = {
  loaded: true,
  attention: [],
  threads: [thread("reader"), thread("writer")],
};

const openChat = (
  options: {
    readonly size?: readonly [number, number];
    readonly fleet?: FleetState;
    /** The Thread to open, or the first. */
    readonly on?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const sent: Submission[] = [];
    const chat: ChatSource = {
      settings: () => ({ open: "chat", click: "chat", hints: true }),
      save: () => ({ problem: null, settings: DEFAULT_SETTINGS.tui }),
      speaker: "human",
      paths: () => Promise.resolve([{ kind: "file", path: "attach.ts" }]),
      prepare: (_thread, input) => () => {
        sent.push(input);
        return Promise.resolve(ok("Accepted"));
      },
      follow: (_thread, event) => {
        event({ type: "recorded", session: "s", previousSession: false, items: [] });
        event({ type: "native", session: "s", items: [] });
        return {
          stop: () => {},
          receipts: () => Promise.resolve([]),
          page: () => Promise.resolve([]),
        };
      },
    };
    const tui = yield* renderTui(...(options.size ?? [70, 24]), {
      chat,
      attaches: true,
      all: true,
      inbox: sampleInbox().source,
    });
    yield* tui.emit(options.fleet ?? FLEET);
    if (options.on) yield* tui.select(options.on);
    yield* tui.press(KEYS.enter);
    const text = () => tui.lines().join("\n");
    yield* tui.renders("the Chat", () => text().includes("‹") && text().includes("›"));
    const rows = () =>
      tui
        .lines()
        .map((line) => line.trim())
        .filter((line) => /^(› )?\/(attach|settings|keys)\b.* (TUI|Settings|shortcuts)$/.test(line))
        .map((line) => line.replace(/ +/g, " "));
    const draft = () =>
      tui
        .lines()
        .findLast((line) => /^ *›/.test(line))
        ?.replace(/^ *› ?/, "");
    const last = () => tui.lines().at(-1) ?? "";
    return {
      ...tui,
      sent,
      text,
      rows,
      draft,
      last,
      shows: (what: string) => tui.renders(`"${what}"`, () => text().includes(what)),
      lacks: (what: string) => tui.renders(`no "${what}"`, () => !text().includes(what)),
      /** Types, and waits for the composer to hold `held`. */
      type: (typed: string, held = typed) =>
        tui.press(typed).pipe(Effect.andThen(tui.renders(held, () => draft() === held))),
      hint: (what: string) => tui.renders(`"${what}" below`, () => last().includes(what)),
    };
  });

describe("the / list", () => {
  it.effect("lists the local commands over the composer, and narrows them as you type", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      const composer = () => chat.lines().findLastIndex((line) => /^ *›/.test(line));
      yield* chat.type("x");
      const before = composer();
      yield* chat.type(BACKSPACE, "");
      yield* chat.type("/");
      expect(chat.rows()).toEqual([
        "› /keys Keyboard shortcuts",
        "/settings Settings",
        "/attach Attach native TUI",
      ]);
      expect(composer()).toBe(before);
      expect(chat.last()).toMatch(/↵ send {2}Tab complete {2}Esc close/);
      yield* chat.type("se", "/se");
      expect(chat.rows()).toEqual(["› /settings Settings"]);
      // Another word for a command finds it too.
      yield* chat.type(CTRL_U, "");
      expect(chat.rows()).toEqual([]);
      yield* chat.type("/help");
      expect(chat.rows()).toEqual(["› /keys Keyboard shortcuts"]);
      expect(chat.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "fix /attach",
    " /attach",
    "/attach now",
    "/compact",
    "/src/tui",
    "a\n/keys",
    "/attach ",
    "/attach\n",
  ])("stays closed for %j, and Enter sends it as written", (body) =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press(paste(body));
      yield* chat.shows(body.trim().split("\n").at(-1)!);
      expect(chat.rows()).toEqual([]);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent).toEqual([{ kind: "message", body }]);
      expect(chat.attached).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("completes with Tab without running, and then runs with Enter", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("/at" + KITTY_TAB);
      yield* chat.renders("the name", () => chat.draft() === "/attach");
      yield* chat.hint("↵ run  Esc close");
      // A second Tab adds nothing.
      yield* chat.press(KEYS.tab);
      yield* chat.type("x", "/attachx");
      yield* chat.type(BACKSPACE, "/attach");
      expect(chat.attached).toEqual([]);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the attach", () => chat.attached.length === 1);
      expect(chat.attached).toEqual(["reader"]);
      yield* chat.renders("an empty composer", () => chat.draft() === "");
      expect(chat.sent).toEqual([]);
      // An undo brings the text back, and runs nothing.
      yield* chat.type(CTRL_Z, "/attach");
      expect(chat.attached).toEqual(["reader"]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a partial match nobody chose, and runs one that was", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.type("/se");
      yield* chat.hint("↵ send");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent).toEqual([{ kind: "message", body: "/se" }]);
      expect(chat.text()).not.toContain("╭─ Settings");
      yield* chat.type("/");
      yield* chat.press(KEYS.up);
      yield* chat.renders("the last row", () => chat.rows()[2]!.startsWith("› /attach"));
      yield* chat.hint("↵ run");
      // Other text is another list, with nothing chosen in it.
      yield* chat.type("a", "/a");
      yield* chat.hint("↵ send");
      yield* chat.press(KEYS.down);
      yield* chat.hint("↵ run");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the attach", () => chat.attached.length === 1);
      expect(chat.sent).toHaveLength(1);
      // The same text typed again is not chosen again.
      yield* chat.type("/a");
      yield* chat.press(KEYS.down);
      yield* chat.hint("↵ run");
      yield* chat.type(CTRL_U, "");
      yield* chat.type("/a");
      yield* chat.hint("↵ send");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 2);
      expect(chat.attached).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("never completes an answer when Tab leaves the Question in the same read", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ fleet: INBOX_SAMPLE, on: "style-pass" });
      yield* chat.shows("Answer question");
      yield* chat.type("/at");
      yield* chat.press(KITTY_TAB + KITTY_TAB + KITTY_TAB);
      yield* chat.shows("Message · Tab for question");
      yield* chat.press(KEYS.tab);
      yield* chat.shows("Answer question");
      expect(chat.draft()).toBe("/at");
    }).pipe(Effect.scoped),
  );

  it.effect("closes with Esc and keeps the draft, until another slash", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.type("/ke");
      yield* chat.press(KITTY_ESC);
      yield* chat.renders("no list", () => chat.rows().length === 0);
      expect(chat.draft()).toBe("/ke");
      yield* chat.type("y", "/key");
      expect(chat.rows()).toEqual([]);
      yield* chat.type(CTRL_U, "");
      yield* chat.type("/keys");
      expect(chat.rows()).toHaveLength(1);
      // The exact name runs with its list closed, too.
      yield* chat.press(KITTY_ESC);
      yield* chat.renders("no list", () => chat.rows().length === 0);
      yield* chat.press(KEYS.enter);
      yield* chat.shows("Chat keys");
      expect(chat.sent).toEqual([]);
      // The next slash is not the one that was dismissed.
      yield* chat.press(KITTY_ESC);
      yield* chat.lacks("Chat keys");
      yield* chat.type("/");
      expect(chat.rows()).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a clicked row", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.type("/");
      const row = chat.lines().findIndex((line) => line.includes("/settings"));
      yield* chat.click(6, row + 1);
      yield* chat.shows("╭─ Settings");
      expect(chat.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("gives the composer back after Settings and the keys", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      // Found by a search first, which a later command must not go back to.
      yield* chat.press(CTRL_P + "keys\r");
      yield* chat.shows("Chat keys");
      yield* chat.click(3, 1);
      yield* chat.lacks("Chat keys");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the Chat", () => chat.text().includes("‹ Fleet"));
      for (const [typed, title] of [
        ["/settings", "╭─ Settings"],
        ["/keys", "Chat keys"],
      ] as const) {
        yield* chat.press(typed + KITTY_ENTER);
        yield* chat.shows(title);
        yield* chat.press(ESC);
        yield* chat.lacks(title);
        expect(chat.text()).not.toContain("esc close");
        yield* chat.renders("an empty composer", () => chat.draft() === "");
        yield* chat.type("hello");
        yield* chat.type(CTRL_U, "");
      }
      expect(chat.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a half-typed command with its Thread", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.type("/set");
      yield* chat.press(CTRL_P);
      yield* chat.shows("esc close");
      yield* chat.press("writer\r");
      yield* chat.renders("the other Chat", () => chat.lines()[0]!.includes("writer"));
      expect(chat.draft()).toBe("");
      expect(chat.rows()).toEqual([]);
      yield* chat.press(CTRL_P);
      yield* chat.shows("esc close");
      yield* chat.press("reader\r");
      yield* chat.renders("the first Chat", () => chat.lines()[0]!.includes("reader"));
      expect(chat.draft()).toBe("/set");
      expect(chat.rows()).toEqual(["› /settings Settings"]);
    }).pipe(Effect.scoped),
  );

  it.effect("shares the composer with the @ list", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.type("/compact @att");
      yield* chat.shows("› @attach.ts");
      expect(chat.rows()).toEqual([]);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the mention", () => chat.draft() === "/compact @attach.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]).toMatchObject({ body: "/compact @attach.ts " });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["/attach", "/keys", "/compact"])("answers a Question with %s as text", (answer) =>
    Effect.gen(function* () {
      const chat = yield* openChat({ fleet: INBOX_SAMPLE, on: "style-pass" });
      yield* chat.shows("Answer question");
      yield* chat.shows("Should the footer drop");
      yield* chat.type(answer);
      expect(chat.rows()).toEqual([]);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the answer", () => chat.sent.length === 1);
      expect(chat.sent[0]).toMatchObject({ kind: "question", answer });
      expect(chat.attached).toEqual([]);
      expect(chat.text()).not.toContain("Chat keys");
    }).pipe(Effect.scoped),
  );

  it.effect("completes a Message before Tab goes to the Question that waits", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ fleet: INBOX_SAMPLE, on: "style-pass" });
      yield* chat.shows("Answer question");
      yield* chat.press(KEYS.tab);
      yield* chat.shows("Message · Tab for question");
      yield* chat.type("/at");
      yield* chat.press(KEYS.tab);
      yield* chat.renders("the name", () => chat.draft() === "/attach");
      expect(chat.text()).toContain("Message · Tab for question");
      yield* chat.press(KITTY_ESC);
      yield* chat.renders("no list", () => chat.rows().length === 0);
      // In one read, Enter finds the Question and not the Message drawn before it.
      yield* chat.press(KITTY_TAB + KITTY_ENTER);
      yield* chat.shows("Answer question");
      expect(chat.attached).toEqual([]);
      expect(chat.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("offers no attach for an archived Thread, nor sends its name", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.update({
        threads: [{ ...thread("reader"), archivedAt: "2026-12-14T00:00:00.000Z" }],
      });
      yield* chat.shows("Archived · read only");
      yield* chat.type("/");
      expect(chat.rows()).toHaveLength(2);
      yield* chat.type("attach", "/attach");
      yield* chat.press(KEYS.enter);
      yield* chat.type("x", "/attachx");
      expect(chat.attached).toEqual([]);
      expect(chat.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [34, 10],
    [28, 8],
    [24, 7],
  ] as const)("fits above the composer at %j", ([columns, height]) =>
    Effect.gen(function* () {
      const chat = yield* openChat({ size: [columns, height] });
      yield* chat.type("/");
      const listed = () => chat.lines().filter((line) => /^ *› \//.test(line));
      for (const name of ["/settings", "/attach", "/keys"]) {
        yield* chat.press(KEYS.down);
        yield* chat.renders(name, () => listed().some((line) => line.includes(name)));
        expect(chat.lines()).toHaveLength(height);
        expect(Math.max(...chat.lines().map((line) => line.length))).toBeLessThanOrEqual(columns);
        expect(chat.lines()[0]).toContain("reader");
        expect(chat.draft()).toBe("/");
        expect(chat.last()).toContain("↵ run");
      }
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the keys", () => chat.text().includes("Chat keys"));
    }).pipe(Effect.scoped),
  );
});
