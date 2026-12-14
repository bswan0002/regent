/** Settings (#898), over Fleet, the Inbox and Chat, saved to a real `config.toml`. */
// @effect-diagnostics nodeBuiltinImport:off -- Writes and reads config files in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { loadSettings } from "../src/config/Config.ts";
import { savePreference } from "../src/config/editSettings.ts";
import type { ChatSource } from "../src/tui/chatSource.ts";
import { err } from "../src/tui/statusLine.ts";
import { tempStateDir } from "./harness.ts";
import { KEYS, QUIET_CHAT, renderTui, type RenderOptions } from "./tuiRender.ts";
import { INBOX_SAMPLE, sampleInbox, thread } from "./tuiSample.ts";

const CTRL_P = "\u0010";
const ESC = "\u001B[27u";
const LEFT = "\u001B[D";
const RIGHT = "\u001B[C";
const HINT = "ctrl+p commands";

const open = (
  config: string | null = null,
  {
    size = [80, 30],
    ...options
  }: RenderOptions & { readonly size?: readonly [number, number] } = {},
) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const file = NodePath.join(dir, "config.toml");
    const write = (text: string) => NodeFS.writeFileSync(file, text);
    if (config !== null) write(config);
    const chat: ChatSource = {
      ...QUIET_CHAT,
      settings: () => {
        const settings = loadSettings(dir);
        return "problem" in settings ? null : settings.tui;
      },
      save: (key, shown, next) => savePreference(dir, key, shown, next),
      prepare: () => () => Promise.resolve(err("The daemon could not save it, so try it again.")),
    };
    const start = renderTui(...size, { chat, attaches: true, ...options });
    const tui = yield* start;
    const text = () => tui.lines().join("\n");
    const shows = (what: string) => tui.renders(`"${what}"`, () => text().includes(what));
    const lacks = (what: string) => tui.renders(`no "${what}"`, () => !text().includes(what));
    return {
      ...tui,
      start,
      text,
      shows,
      lacks,
      write,
      saved: () => NodeFS.readFileSync(file, "utf8"),
      /** The line of a preference, without the dialog's edges. */
      row: (title: string) =>
        tui
          .lines()
          .find((line) => new RegExp(`│ ${title} `).test(line))
          ?.replace(/^.*│ (.*) │.*$/, "$1")
          .replace(/ +/g, " ")
          .trim(),
      at: (what: string) => {
        const row = tui.lines().findIndex((line) => line.includes(what));
        return { row: row + 1, column: (tui.lines()[row] ?? "").indexOf(what) + 1 };
      },
      /** Back to the search, then to the screen under it. */
      leave: Effect.gen(function* () {
        yield* tui.press(ESC);
        yield* shows("esc close");
        yield* tui.press(ESC);
        yield* lacks("esc close");
      }),
      /** Resizes, and waits for a frame of that size. */
      fit: (columns: number, rows: number) =>
        Effect.gen(function* () {
          yield* tui.resize(columns, rows);
          yield* tui.renders(`${columns}x${rows}`, () => {
            const lengths = tui.lines().map((line) => line.length);
            return lengths.length === rows && Math.max(...lengths) <= columns;
          });
        }),
      /** Goes to an Inbox item by its Thread. */
      item: (name: string) =>
        Effect.gen(function* () {
          yield* tui.press("i");
          yield* shows("For you");
          yield* tui.press("g");
          const at = () => tui.lines().findIndex((line) => line.startsWith("▌"));
          yield* tui.renders(
            "the first item",
            () => tui.lines()[at() - 1]?.includes("For you") === true,
          );
          const chosen = () => tui.selectedLine()?.includes(name) === true;
          while (!chosen()) {
            const before = at();
            yield* tui.press(KEYS.down);
            yield* tui.renders("the next item", () => at() !== before);
          }
        }),
      /** Finds a command or a preference, and chooses it. */
      choose: (query: string, found: string) =>
        Effect.gen(function* () {
          yield* tui.press(CTRL_P);
          yield* shows("esc close");
          yield* tui.press(query);
          yield* shows(`› ${query}`);
          yield* shows(found);
          yield* tui.press(KEYS.enter);
          yield* shows("╭─ Settings");
        }),
    };
  });

const FLEET = {
  loaded: true,
  attention: [],
  threads: [thread("alpha"), thread("beta")],
} as const;

describe("Settings", () => {
  it.effect("opens at the preference searched for, unchanged, and Esc restores the search", () =>
    Effect.gen(function* () {
      const tui = yield* open("# mine\n");
      yield* tui.emit(FLEET);
      yield* tui.press(CTRL_P);
      yield* tui.shows("Settings");
      // The preferences are found by a search, and do not crowd the list before one.
      expect(tui.text()).not.toContain("Setting:");
      yield* tui.press(ESC);
      yield* tui.lacks("esc close");
      yield* tui.choose("mouse", "Setting: Click");
      expect(tui.row("Click")).toBe("Click ‹ Follow Enter ›");
      expect(tui.row("Enter opens")).toBe("Enter opens Chat");
      expect(tui.saved()).toBe("# mine\n");
      yield* tui.press(ESC);
      yield* tui.shows("› mouse");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("╭─ Settings");
      // Ctrl+P goes back to the search too.
      yield* tui.press(CTRL_P);
      yield* tui.shows("› mouse");
      yield* tui.press(ESC);
      yield* tui.lacks("esc close");
      expect(tui.saved()).toBe("# mine\n");
    }).pipe(Effect.scoped),
  );

  it.effect("cycles either way, saves each change at once, and applies it without a restart", () =>
    Effect.gen(function* () {
      const text = "# mine\nwake_budget = 7 # few\n\n[tui]\nopen = 'chat' # for now\n";
      const tui = yield* open(text);
      yield* tui.emit(FLEET);
      yield* tui.shows("⏎ chat");
      yield* tui.choose("enter opens", "Setting: Enter opens");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("Attach", () => tui.row("Enter opens") === "Enter opens ‹ Attach ›");
      expect(tui.saved()).toBe(text.replace("'chat'", '"attach"'));
      // The Fleet under the dialog already says so.
      expect(tui.lines().at(-1)).toContain("⏎ open");
      yield* tui.press(RIGHT);
      yield* tui.renders("Chat", () => tui.row("Enter opens") === "Enter opens ‹ Chat ›");
      yield* tui.press(KEYS.down);
      for (const [key, label, line] of [
        [RIGHT, "Chat", 'click = "chat"\n'],
        [LEFT, "Follow Enter", ""],
        [LEFT, "Select", 'click = "select"\n'],
        [LEFT, "Attach", 'click = "attach"\n'],
      ] as const) {
        yield* tui.press(key);
        yield* tui.renders(label, () => tui.row("Click") === `Click ‹ ${label} ›`);
        expect(tui.saved()).toBe(text.replace("'chat'", '"chat"') + line);
      }
      yield* tui.leave;
      const { row, column } = tui.at("beta");
      yield* tui.click(column, row);
      yield* tui.renders("the attach", () => tui.attached.includes("beta"));
      // A TUI opened later reads the same.
      const next = yield* tui.start;
      yield* next.emit(FLEET);
      const second = next.lines().findIndex((line) => line.includes("beta"));
      yield* next.click(column, second + 1);
      yield* next.renders("the attach", () => next.attached.includes("beta"));
    }).pipe(Effect.scoped),
  );

  it.effect("makes a click follow Enter, whatever that is, or only select", () =>
    Effect.gen(function* () {
      const tui = yield* open('[tui]\nopen = "attach"\nclick = "select"\n');
      yield* tui.emit(FLEET);
      const click = (name: string) => {
        const { row, column } = tui.at(name);
        return tui.click(column, row);
      };
      yield* click("beta");
      yield* tui.renders("the selection", () => tui.selectedLine()?.includes("beta") === true);
      expect(tui.attached).toEqual([]);
      yield* tui.choose("mouse", "Setting: Click");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("Follow", () => tui.row("Click") === "Click ‹ Follow Enter ›");
      expect(tui.saved()).toBe('[tui]\nopen = "attach"\n');
      yield* tui.leave;
      yield* click("alpha");
      yield* tui.renders("the attach", () => tui.attached.includes("alpha"));
    }).pipe(Effect.scoped),
  );

  it.effect("shows why a change was not saved, and keeps the value that is", () =>
    Effect.gen(function* () {
      const tui = yield* open('[tui]\nopen = "attach"\n');
      yield* tui.emit(FLEET);
      yield* tui.choose("enter opens", "Setting: Enter opens");
      // Edited elsewhere meanwhile: that value is shown, and not written over.
      tui.write('[tui]\nopen = "chat"\n');
      // Nor by a second key in the same read, typed at the old value.
      yield* tui.press(RIGHT + RIGHT);
      yield* tui.shows("Not saved.");
      expect(tui.row("Enter opens")).toBe("Enter opens ‹ Chat ›");
      expect(tui.saved()).toBe('[tui]\nopen = "chat"\n');
      yield* tui.press(KEYS.enter);
      yield* tui.lacks("Not saved.");
      expect(tui.saved()).toBe('[tui]\nopen = "attach"\n');
      tui.write("[tui\n");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("line 1");
      expect(tui.row("Enter opens")).toBe("Enter opens ‹ Attach ›");
      expect(tui.saved()).toBe("[tui\n");
      yield* tui.press(ESC);
      yield* tui.press(KEYS.enter);
      yield* tui.shows("config.toml is not valid");
      expect(tui.row("Enter opens")).toBe("Enter opens ‹ Attach ›");
    }).pipe(Effect.scoped),
  );

  it.effect("takes a click on a row or outside it, and no key typed before it is drawn", () =>
    Effect.gen(function* () {
      const tui = yield* open("");
      yield* tui.emit(FLEET);
      yield* tui.press(CTRL_P);
      yield* tui.shows("esc close");
      // The second Enter was typed at the search, not at what it opened.
      yield* tui.press("shortcut hints\r\r");
      yield* tui.shows("╭─ Settings");
      expect(tui.row("Shortcut hints")).toBe("Shortcut hints ‹ On ›");
      const { row, column } = tui.at("Enter opens");
      yield* tui.click(column, row);
      yield* tui.renders("Attach", () => tui.row("Enter opens") === "Enter opens ‹ Attach ›");
      yield* tui.click(1, 1);
      yield* tui.shows("› shortcut hints");
      expect(tui.attached).toEqual([]);
      expect(tui.text()).not.toContain("‹ Fleet");
    }).pipe(Effect.scoped),
  );

  it.effect("fits any size, with the value and an error in sight", () =>
    Effect.gen(function* () {
      const tui = yield* open("");
      yield* tui.emit(FLEET);
      yield* tui.choose("mouse", "Setting: Click");
      for (const [columns, rows] of [
        [40, 12],
        [20, 12],
        [20, 7],
        [16, 7],
        [80, 5],
      ] as const) {
        yield* tui.fit(columns, rows);
        yield* tui.shows("Click");
        if (rows > 5) expect(tui.text()).toContain("Follow Enter");
      }
      tui.write("[tui\n");
      yield* tui.fit(20, 7);
      yield* tui.press(RIGHT);
      yield* tui.shows("Not saved.");
      yield* tui.shows("line 1");
      yield* tui.shows("Click");
    }).pipe(Effect.scoped),
  );
});

describe("the hints preference", () => {
  it.effect("takes the reminders off each screen at once, and Ctrl+P still works", () =>
    Effect.gen(function* () {
      const tui = yield* open("");
      yield* tui.emit(FLEET);
      yield* tui.shows(HINT);
      yield* tui.choose("hints", "Setting: Shortcut hints");
      yield* tui.press(KEYS.enter);
      yield* tui.lacks(HINT);
      expect(tui.saved()).toBe("[tui]\nhints = false\n");
      // The dialogs keep the keys that work them.
      expect(tui.text()).toContain("esc back");
      expect(tui.lines().at(-1)).toBe("");
      yield* tui.leave;
      yield* tui.press("m");
      yield* tui.shows("Esc close");
      yield* tui.press("\u001B");
      yield* tui.lacks("Esc close");
      // Where the hint was, a click does nothing.
      yield* tui.click(75, 30);
      yield* tui.press("?");
      yield* tui.shows("Esc close help");
      expect(tui.text()).toContain("Ctrl+P");
      yield* tui.press("?");
      yield* tui.lacks("Esc close help");
      yield* tui.press("X");
      yield* tui.shows("y archive");
      yield* tui.press("n");
      yield* tui.shows("Kept alpha.");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("‹ Fleet");
      yield* tui.press("draft");
      yield* tui.shows("› draft");
      expect(tui.lines().at(-1)).toBe("");
      // With the mouse off, the way to have it back stays.
      yield* tui.press("\u0014");
      yield* tui.shows("^T resume mouse");
      expect(tui.text()).not.toContain("ctrl+p");
      yield* tui.choose("hints", "Setting: Shortcut hints");
      yield* tui.press(LEFT);
      yield* tui.shows("ctrl+p");
      expect(tui.saved()).toBe("[tui]\nhints = true\n");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps what decides an approval, in the Inbox and Chat", () =>
    Effect.gen(function* () {
      const tui = yield* open("[tui]\nhints = false\n", { inbox: sampleInbox().source });
      yield* tui.emit(INBOX_SAMPLE);
      yield* tui.item("fix-peek-scroll");
      yield* tui.shows("y allow");
      expect(tui.lines().at(-1)).toMatch(/y allow .*d deny/);
      expect(tui.lines().at(-1)).not.toContain("ctrl+p");
      yield* tui.press("C");
      yield* tui.shows("Allow Bash?");
      yield* tui.press("y");
      yield* tui.shows("↵ confirm");
      expect(tui.lines().at(-1)).toMatch(/↵ confirm.*Esc cancel$/);
    }).pipe(Effect.scoped),
  );
});

describe("Chat's last row in a narrow pane", () => {
  it.effect("holds what the next key does and ctrl+p, with a long error above", () =>
    Effect.gen(function* () {
      const tui = yield* open("", { inbox: sampleInbox().source });
      yield* tui.emit(INBOX_SAMPLE);
      yield* tui.item("fix-peek-scroll");
      yield* tui.shows("y allow");
      yield* tui.press("C");
      yield* tui.shows("Allow Bash?");
      const last = () => tui.lines().at(-1) ?? "";
      const each = (cue: RegExp) =>
        Effect.gen(function* () {
          for (const [columns, rows] of [
            [40, 12],
            [32, 12],
            [28, 12],
            [28, 7],
          ] as const) {
            yield* tui.fit(columns, rows);
            yield* tui.renders(`${cue} at ${columns}`, () => cue.test(last()));
            expect(last()).toMatch(/ ctrl\+p( commands)?$/);
          }
        });
      yield* each(/Tab/);
      // A choice takes the whole call in sight.
      yield* tui.fit(40, 12);
      yield* tui.press("y");
      yield* each(/↵ confirm/);
      yield* tui.fit(40, 12);
      yield* tui.press(KEYS.enter);
      yield* tui.renders(
        "the error",
        () => tui.lines()[1]?.includes("× The daemon could") === true,
      );
      yield* each(/Tab|↵ confirm/);
      expect(tui.lines()[1]).toContain("× The daemon could");
    }).pipe(Effect.scoped),
  );

  it.effect("says how to leave a denial beside ctrl+p, with more of the call above", () =>
    Effect.gen(function* () {
      const tui = yield* open("", { inbox: sampleInbox().source });
      yield* tui.emit(INBOX_SAMPLE);
      yield* tui.item("fix-peek-scroll");
      yield* tui.press("C");
      yield* tui.shows("Allow Bash?");
      yield* tui.press("d");
      yield* tui.shows("↵ deny");
      yield* tui.fit(28, 7);
      yield* tui.renders("both", () =>
        / ↵ deny {2}Esc cancel {2}ctrl\+p$/.test(tui.lines().at(-1) ?? ""),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps both through a Question and the keys down to 20 columns", () =>
    Effect.gen(function* () {
      const tui = yield* open("", {
        inbox: sampleInbox().source,
        all: true,
      });
      yield* tui.emit(INBOX_SAMPLE);
      yield* tui.item("style-pass");
      yield* tui.press("C");
      yield* tui.shows("↵ answer");
      const last = () => tui.lines().at(-1) ?? "";
      for (const columns of [40, 30, 20]) {
        yield* tui.fit(columns, 12);
        yield* tui.renders("both", () => /↵ answer +ctrl\+p( commands)?$/.test(last()));
      }
      yield* tui.press(`${CTRL_P}keys\r`);
      yield* tui.renders("the keys", () => /Esc close .*ctrl\+p$/.test(last()));
    }).pipe(Effect.scoped),
  );
});
