/** Ctrl+P (#897): Threads and commands over Fleet, the Inbox and Chat, as a user sees them. */
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { AttentionItemView } from "../src/attention/attention.ts";
import type { ChatEntry } from "../src/chat/operations.ts";
import type { TuiSettings } from "../src/config/Config.ts";
import type { RequestView } from "../src/requests/operations.ts";
import type { ChatSource } from "../src/tui/chatSource.ts";
import type { FleetState } from "../src/tui/fleetModel.ts";
import type { InboxSource } from "../src/tui/inboxSource.ts";
import { ok } from "../src/tui/statusLine.ts";
import { defaultTheme } from "../src/tui/theme.ts";
import { vi } from "vite-plus/test";
import { realDeadline } from "./realWait.ts";
import { KEYS, type RenderOptions, renderTui } from "./tuiRender.ts";
import {
  APPROVAL,
  INBOX_SAMPLE,
  itemId,
  NOW,
  QUESTION,
  SAMPLE,
  sampleInbox,
  thread,
} from "./tuiSample.ts";

// Selection, marks and dimming are styles: set before chalk reads it at import.
vi.hoisted(() => {
  process.env["FORCE_COLOR"] = "3";
});

const CTRL_P = "\u0010";
const ESC = "\u001B";
/** Escape that no later key can be read as part of. */
const KITTY_ESC = "\u001B[27u";
/** The line the query is typed on, or undefined while the palette is closed. */
const queryOf = (lines: ReadonlyArray<string>) => lines.find((line) => /│ › .*│/.test(line));

const raise = (
  id: string,
  kind: AttentionItemView["kind"],
  cause: string,
  minutes = 1,
  seenAt: string | null = null,
): AttentionItemView => ({
  id: itemId(cause),
  kind,
  threadId: id,
  thread: `regent:${id}`,
  summary: `${id} waits`,
  hint: "",
  createdAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000)),
  seenAt,
  resolvedAt: null,
  resolution: null,
});

const open = (
  options: RenderOptions & {
    readonly size?: readonly [number, number];
    readonly fleet?: FleetState;
    readonly settings?: Partial<TuiSettings>;
  } = {},
) =>
  Effect.gen(function* () {
    const visits: Array<string> = [];
    const sent: Array<{ readonly thread: string; readonly body: unknown }> = [];
    const chat: ChatSource = {
      settings: () => ({ open: "chat", click: "chat", ...options.settings }),
      speaker: "human",
      read: () => Promise.resolve(),
      lifecycle: {
        enter: (_settings, { name }) => {
          visits.push(`enter ${name}`);
          return () => visits.push(`leave ${name}`);
        },
        drain: () => Promise.resolve(),
      },
      prepare: (id, input) => () => {
        sent.push({ thread: id, body: input });
        return Promise.resolve(ok("Sent"));
      },
      follow: (name, emit) => {
        const said: ChatEntry = {
          id: `said-${name}`,
          at: 1,
          kind: "assistant",
          text: `History of ${name}.`,
        };
        emit({ type: "recorded", session: "s", previousSession: false, items: [said] });
        emit({ type: "native", session: "s", items: [] });
        return {
          stop: () => {},
          receipts: () => Promise.resolve([]),
          page: () => Promise.resolve([]),
        };
      },
    };
    const tui = yield* renderTui(...(options.size ?? [80, 30]), { chat, ...options });
    yield* tui.emit(options.fleet ?? SAMPLE);
    const text = () => tui.lines().join("\n");
    const isOpen = () => queryOf(tui.lines()) !== undefined;
    /** The palette's lines, inside its border. */
    const listed = () => {
      const lines = tui.lines();
      const at = lines.findIndex((line) => /│ › .*│/.test(line));
      const left = lines[at]?.indexOf("│ › ") ?? 0;
      const end = lines.findIndex((line, row) => row > at && line.indexOf("╰─") === left);
      return lines
        .slice(at + 1, end)
        .map((line) => line.slice(left + 1, line.lastIndexOf("│")).trim())
        .filter((line) => line !== "");
    };
    const shows = (what: string) => tui.renders(`"${what}"`, () => text().includes(what));
    return {
      ...tui,
      text,
      visits,
      sent,
      isOpen,
      listed,
      shows,
      row: (what: string) => {
        const at = tui.lines().findIndex((line) => line.includes(what));
        return { row: at + 1, column: (tui.lines()[at] ?? "").indexOf(what) + 1 };
      },
      rawRow: (what: string) =>
        tui.raw().split("\n")[tui.lines().findIndex((line) => line.includes(what))] ?? "",
      palette: Effect.gen(function* () {
        yield* tui.press(CTRL_P);
        yield* tui.renders("the palette", isOpen);
      }),
      closed: () => tui.renders("no palette", () => !isOpen()),
      type: (query: string) =>
        Effect.gen(function* () {
          yield* tui.press(query);
          yield* tui.renders("the query", () => queryOf(tui.lines())?.includes(query) === true);
        }),
      /** Goes to a Thread by its name, from any screen. */
      goTo: (name: string) =>
        Effect.gen(function* () {
          yield* tui.press(CTRL_P);
          yield* tui.renders("the palette", isOpen);
          yield* tui.press(name);
          yield* tui.renders("the query", () => queryOf(tui.lines())?.includes(name) === true);
          yield* tui.press(KEYS.enter);
          yield* tui.renders("its Chat", () => text().includes(`History of ${name}.`));
        }),
    };
  });

/** The row the palette's selection is on, by its tint. */
const SELECTION = "\u001B[48;2;44;49;58m";
const FRESH = "\u001B[95m";
const DIM = "\u001B[2m";

const question = (id: string, of: string, task: string) => ({
  ...QUESTION,
  id,
  requester: `regent/${of}`,
  requesterId: of,
  task,
  firstLine: task,
});

/** Two Threads in `regent`, the first with a Question, and an Inbox that can show it. */
const asking = () => {
  const questions = new Map<string, RequestView>([
    ["q1", question("q1", "alpha", "Which colour?")],
    ["q2", question("q2", "alpha", "Which shape?")],
  ]);
  const inbox: InboxSource = {
    ...sampleInbox().source,
    question: (id) => Promise.resolve(questions.get(id) ?? null),
    approval: (id) => Promise.resolve({ ...APPROVAL, id, threadId: "beta" }),
  };
  const q1 = raise("alpha", "question-unanswered", "question-unanswered:q1", 9);
  const fleet: FleetState = {
    loaded: true,
    threads: [thread("alpha", { attention: 1 }), thread("beta"), thread("gamma")],
    attention: [q1],
  };
  return { inbox, fleet, q1 };
};

describe("the command palette", () => {
  it.effect("opens over the Fleet without moving it, lists what waits, and closes", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      const before = tui.lines();
      expect(before.at(-1)).toMatch(/ctrl\+p commands$/);
      yield* tui.palette;
      const during = tui.lines();
      expect(during).toHaveLength(before.length);
      expect(during[0]).toBe(before[0]);
      expect(during.at(-1)).toBe(before.at(-1));
      expect(tui.raw().split("\n")[0]).toContain(DIM);
      expect(tui.listed().slice(0, 5)).toEqual([
        "Waiting for you",
        "■ fix-peek-scroll  needs approval",
        "● lead  Message",
        "◌ band-dots  problem",
        "Commands",
      ]);
      expect(tui.listed()).toContainEqual(expect.stringMatching(/^Archive… {2}lead +X$/));
      yield* tui.press(ESC);
      yield* tui.closed();
      expect(tui.lines()).toEqual(before);
      // The same key closes it too, held Escape does not quit, and bare `p` is still the scope.
      yield* tui.press(ESC);
      yield* tui.press(CTRL_P);
      yield* tui.renders("the palette again", tui.isOpen);
      yield* tui.press(CTRL_P);
      yield* tui.closed();
      yield* tui.press("p");
      yield* tui.shows("pi-package");
    }),
  );

  it.effect("finds folded children, toggles the project with the query kept, and takes >", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      yield* tui.press("\u001B[D");
      yield* tui.renders("the fold", () => !tui.text().includes("● tui-design"));
      yield* tui.palette;
      yield* tui.type("style");
      expect(tui.text()).toContain("No matches");
      yield* tui.press(KEYS.tab);
      yield* tui.renders("the other project", () => tui.text().includes("◐ style-pass"));
      expect(queryOf(tui.lines())).toContain("› style");
      expect(tui.rawRow("◐ style-pass")).toContain("pi-package");
      yield* tui.press(KEYS.tab);
      yield* tui.shows("No matches");
      yield* tui.press("\u0015");
      yield* tui.type("tui-d");
      expect(tui.listed().slice(0, 2)).toEqual(["Threads", "● tui-design"]);
      yield* tui.press(KEYS.enter);
      yield* tui.shows("History of tui-design.");
      // Back in the Fleet, its row is the one it is folded under.
      yield* tui.press(ESC);
      yield* tui.renders("the Fleet", () => tui.selectedLine()?.includes("lead") === true);
      expect(tui.text()).not.toContain("● tui-design");
      // Each opening starts in the current project, with no query, and lists what was visited.
      yield* tui.palette;
      expect(tui.listed()).toContain("Recent");
      expect(tui.listed()).toContain("● tui-design");
      yield* tui.type(">arch");
      expect(tui.listed().slice(0, 2)).toEqual([
        "Commands",
        expect.stringMatching(/^Archive… {2}lead +X$/),
      ]);
      expect(tui.listed()).not.toContain("Threads");
    }),
  );

  it.effect("runs a command on the selection, and asks first as its key does", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      yield* tui.palette;
      yield* tui.type("archive");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("Archive lead?");
      // The question is not interrupted, and Ctrl+P does not answer it.
      yield* tui.press(CTRL_P);
      yield* tui.press("n");
      yield* tui.shows("Kept lead.");
      expect(tui.archived).toEqual([]);
      expect(tui.isOpen()).toBe(false);
    }),
  );

  it.effect("takes the place of the Thread menu, and offers no scope outside a project", () =>
    Effect.gen(function* () {
      const tui = yield* open({ home: null });
      yield* tui.press("m");
      yield* tui.shows("│ Archive…");
      yield* tui.palette;
      expect(tui.text()).not.toContain("tab ");
      expect(tui.text()).toContain("All projects");
      expect(tui.text()).not.toContain("in Fleet");
      yield* tui.type("style");
      expect(tui.rawRow("◐ style-pass")).toContain("pi-package");
      yield* tui.press(ESC);
      yield* tui.closed();
      expect(tui.text()).not.toContain("│ Archive…");
    }),
  );

  it.effect("finds the keys by any name, and goes back from them to the search", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      for (const alias of ["keys", "help", "shortcuts"]) {
        yield* tui.palette;
        yield* tui.type(alias);
        expect(tui.listed()[1]).toMatch(/^Keyboard shortcuts +\?$/);
        yield* tui.press(KEYS.enter);
        yield* tui.shows("╭─ Keys");
        yield* tui.press(ESC);
        yield* tui.renders("the search", tui.isOpen);
        expect(queryOf(tui.lines())).toContain(`› ${alias}`);
        yield* tui.press(ESC);
        yield* tui.closed();
        expect(tui.text()).not.toContain("╭─ Keys");
      }
      yield* tui.press("?");
      yield* tui.shows("╭─ Keys");
      yield* tui.palette;
      yield* tui.press(ESC);
      yield* tui.closed();
      expect(tui.text()).not.toContain("╭─ Keys");
    }),
  );

  it.effect("does the same over Chat, where ? is text and the keys keep the draft", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      yield* tui.goTo("reviewer-1");
      yield* tui.press("why?");
      yield* tui.shows("› why?");
      yield* tui.palette;
      expect(tui.listed().join("\n")).not.toMatch(/Archive|Latest|latest/);
      yield* tui.type("help");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("Chat keys");
      expect(tui.text()).toContain("Ctrl+P");
      expect(tui.text()).not.toContain("Ctrl+O");
      expect(tui.lines().at(-1)).toMatch(/ctrl\+p commands$/);
      yield* tui.press(ESC);
      yield* tui.renders("the search", tui.isOpen);
      expect(queryOf(tui.lines())).toContain("› help");
      yield* tui.press(ESC);
      yield* tui.closed();
      yield* tui.shows("› why?");
    }),
  );
});

describe("results while the palette is open", () => {
  const changed = (more: ReadonlyArray<AttentionItemView>) => ({ attention: [...more] });

  it.effect("keeps its rows, and lets arrivals in with one row, in order and marked", () =>
    Effect.gen(function* () {
      const tui = yield* open({
        fleet: {
          loaded: true,
          threads: ["a1", "b2", "c3", "d4"].map((name) => thread(name)),
          attention: [raise("b2", "message-to-human", "message-to-human:m1", 9)],
        },
      });
      yield* tui.palette;
      const rows = () => tui.listed().filter((line) => /^[○↓]/.test(line));
      expect(rows()).toEqual(["○ b2  Message"]);
      const message = raise("b2", "message-to-human", "message-to-human:m1", 9);
      const approval = raise("c3", "approval-pending", "approval:ap", 3);
      const asked = raise("a1", "question-unanswered", "question-unanswered:q", 2);
      yield* tui.update(changed([message, asked]));
      yield* tui.shows("↓ Show 1 new result");
      yield* tui.update(changed([message, asked, approval]));
      yield* tui.shows("↓ Show 2 new results");
      expect(rows()).toEqual(["○ b2  Message", "↓ Show 2 new results"]);
      expect(tui.rawRow("b2  Message")).toContain(SELECTION);
      expect(tui.rawRow("↓ Show 2")).toContain(FRESH);
      yield* tui.press(KEYS.down);
      yield* tui.renders("the row selected", () => tui.rawRow("↓ Show 2").includes(SELECTION));
      yield* tui.press(KEYS.enter);
      yield* tui.shows("○ c3  needs approval");
      expect(rows()).toEqual(["○ c3  needs approval", "○ a1  asks you", "○ b2  Message"]);
      expect(tui.rawRow("c3  needs")).toContain(SELECTION);
      expect(tui.rawRow("c3  needs")).toContain(FRESH);
      expect(tui.rawRow("a1  asks")).toContain(FRESH);
      expect(tui.rawRow("b2  Message")).not.toContain(FRESH);
      // A later arrival waits in its turn, and the earlier ones stay marked.
      const late = raise("d4", "question-unanswered", "question-unanswered:z", 1);
      yield* tui.update(changed([message, asked, approval, late]));
      yield* tui.shows("↓ Show 1 new result");
      expect(tui.rawRow("a1  asks")).toContain(FRESH);
      // Opening it again lists them all, with none marked.
      yield* tui.press(ESC);
      yield* tui.closed();
      yield* tui.palette;
      expect(rows()).toHaveLength(4);
      expect(tui.raw()).not.toContain(FRESH);
    }),
  );

  it.effect("never opens the row that took a chosen one's place", () =>
    Effect.gen(function* () {
      const tui = yield* open({
        fleet: {
          loaded: true,
          threads: ["first", "second"].map((name) => thread(name)),
          attention: [
            raise("first", "message-to-human", "message-to-human:m1", 9),
            raise("second", "message-to-human", "message-to-human:m2", 8),
          ],
        },
      });
      yield* tui.palette;
      expect(tui.rawRow("○ first  M")).toContain(SELECTION);
      yield* tui.update({ threads: [], removed: ["first"] });
      yield* tui.renders("it gone", () => !tui.listed().join().includes("first  M"));
      yield* tui.press(KEYS.enter);
      yield* tui.shows("That result is gone.");
      expect(tui.visits).toEqual([]);
      yield* tui.press(KEYS.down);
      yield* tui.renders("the next row", () => tui.rawRow("○ second  M").includes(SELECTION));
      yield* tui.press(KEYS.enter);
      yield* tui.shows("History of second.");
    }),
  );
});

describe("results that end while the palette is open", () => {
  const waits = (...ids: ReadonlyArray<string>) => ({
    ...thread("alpha", { state: "waiting" }),
    waits: ids.map((id) => ({ id, command: ["true"], startedAt: NOW, timeoutMs: 1000 })),
  });

  it.effect("cancels no other wait than the one the command was listed for", () =>
    Effect.gen(function* () {
      const tui = yield* open({
        fleet: { loaded: true, threads: [waits("wait-a", "wait-b") as never], attention: [] },
      });
      yield* tui.palette;
      yield* tui.type("cancel");
      yield* tui.update({ threads: [waits("wait-b") as never] });
      const chosen = () => tui.rawRow("Cancel oldest").includes(SELECTION);
      yield* tui.renders("another wait in its place", () => !chosen());
      yield* tui.press(KEYS.enter);
      yield* tui.shows("That result is gone.");
      expect(tui.cancelled).toEqual([]);
      yield* tui.press(KEYS.down);
      yield* tui.renders("the next wait", chosen);
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the cancel", () => tui.cancelled.length === 1);
      expect(tui.cancelled).toEqual(["wait-b"]);
    }),
  );

  it.effect("drops a Thread whose last Question closed, and announces its next one", () =>
    Effect.gen(function* () {
      const { inbox, fleet } = asking();
      const tui = yield* open({ inbox, fleet });
      yield* tui.palette;
      yield* tui.shows("○ alpha  asks you");
      yield* tui.update({ attention: [] });
      yield* tui.renders("no waiting Thread", () => !tui.text().includes("Waiting for you"));
      yield* tui.press(KEYS.enter);
      yield* tui.shows("That result is gone.");
      expect(tui.visits).toEqual([]);
      const next = raise("alpha", "question-unanswered", "question-unanswered:q2", 1);
      yield* tui.update({ attention: [next] });
      yield* tui.shows("↓ Show 1 new result");
      expect(tui.text()).not.toContain("○ alpha  asks you");
    }),
  );
});

describe("switching Threads", () => {
  it.effect("lists a Thread as recent once its TUI opens, and not when that fails", () =>
    Effect.gen(function* () {
      const { fleet } = asking();
      const quiet = { ...fleet, attention: [] };
      const failing = yield* open({ fleet: quiet, failure: "No layout." });
      yield* failing.press("o");
      yield* failing.shows("No layout.");
      yield* failing.palette;
      expect(failing.listed()).not.toContain("Recent");
      const tui = yield* open({ fleet: quiet, attaches: true });
      yield* tui.press("o");
      yield* tui.shows("Opened.");
      yield* tui.palette;
      expect(tui.listed().slice(0, 2)).toEqual(["Recent", "○ alpha"]);
    }),
  );

  it.effect("leaves and enters each Chat once, and none to stay or cancel", () =>
    Effect.gen(function* () {
      const { inbox, fleet } = asking();
      const tui = yield* open({ inbox, fleet });
      yield* tui.goTo("beta");
      yield* tui.palette;
      yield* tui.press(ESC);
      yield* tui.closed();
      yield* tui.palette;
      yield* tui.type("beta");
      yield* tui.press(KEYS.enter);
      yield* tui.closed();
      expect(tui.visits).toEqual(["enter beta"]);
      yield* tui.goTo("gamma");
      expect(tui.visits).toEqual(["enter beta", "leave beta", "enter gamma"]);
      // The last Thread visited comes first, and the one on the screen is left out.
      yield* tui.goTo("beta");
      yield* tui.palette;
      const listed = tui.listed();
      expect(listed.slice(listed.indexOf("Recent")).slice(0, 2)).toEqual(["Recent", "○ gamma"]);
      expect(listed).not.toContain("○ beta");
      yield* tui.press(ESC);
      yield* tui.closed();
      // One step back, to the Fleet, on the Thread seen last.
      yield* tui.press(ESC);
      yield* tui.renders("the Fleet", () => tui.selectedLine()?.includes("beta") === true);
      expect(tui.visits.at(-1)).toBe("leave beta");
    }),
  );

  it.effect("resumes a Question's answer at its caret after an approval elsewhere", () =>
    Effect.gen(function* () {
      const { inbox, fleet, q1 } = asking();
      const tui = yield* open({ inbox, fleet });
      yield* tui.goTo("alpha");
      yield* tui.shows("Which colour?");
      yield* tui.press("red blue");
      yield* tui.shows("› red blue");
      for (let i = 0; i < 4; i++) yield* tui.press("\u001B[D");
      yield* tui.palette;
      // An approval that arrives takes neither the focus nor the rows.
      const approval = raise("beta", "approval-pending", "approval:ap-9", 1);
      yield* tui.update({ attention: [q1, approval] });
      yield* tui.shows("↓ Show 1 new result");
      yield* tui.type("beta");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("History of beta.");
      yield* tui.shows("Allow");
      yield* tui.goTo("alpha");
      yield* tui.shows("› red blue");
      yield* tui.press("and ");
      yield* tui.shows("› red and blue");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the answer", () => tui.sent.length === 1);
      expect(tui.sent).toEqual([
        {
          thread: "alpha",
          body: { kind: "question", questionId: "q1", answer: "red and blue" },
        },
      ]);
    }),
  );

  it.effect("shows a Question that closed meanwhile, and gives its answer to no other", () =>
    Effect.gen(function* () {
      const { inbox, fleet } = asking();
      const tui = yield* open({ inbox, fleet });
      yield* tui.goTo("alpha");
      yield* tui.press("red");
      yield* tui.shows("› red");
      yield* tui.goTo("beta");
      const other = raise("alpha", "question-unanswered", "question-unanswered:q2", 1);
      yield* tui.update({ attention: [other] });
      yield* tui.goTo("alpha");
      yield* tui.shows("no longer open");
      yield* tui.shows("› red");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("Cannot send here.");
      expect(tui.sent).toEqual([]);
      // The same while the palette is over it.
      yield* tui.press(KEYS.tab);
      yield* tui.shows("Which shape?");
      yield* tui.press("round");
      yield* tui.shows("› round");
      yield* tui.palette;
      yield* tui.update({ attention: [] });
      yield* tui.press(ESC);
      yield* tui.closed();
      yield* tui.shows("no longer open");
      expect(tui.text()).toContain("› round");
    }),
  );

  it.effect("goes back to the Inbox as it was, with its draft", () =>
    Effect.gen(function* () {
      const { source } = sampleInbox();
      const tui = yield* open({ inbox: source, fleet: INBOX_SAMPLE });
      yield* tui.press("i");
      yield* tui.shows("For you");
      const selected = () => tui.selectedLine();
      expect(selected()).toContain("lead");
      yield* tui.press("r");
      yield* tui.shows("reply to lead ›");
      yield* tui.press("on it");
      yield* tui.shows("› on it");
      const before = selected();
      yield* tui.goTo("reviewer-1");
      yield* tui.press(ESC);
      yield* tui.shows("reply to lead › on it");
      expect(selected()).toBe(before);
      yield* tui.palette;
      yield* tui.press(ESC);
      yield* tui.closed();
      yield* tui.press("!");
      yield* tui.shows("› on it!");
      yield* tui.press(ESC);
      yield* tui.renders("no composer", () => !tui.text().includes("reply to lead ›"));
      // Without a draft, the item of the last Thread is selected.
      yield* tui.goTo("band-dots");
      yield* tui.press(ESC);
      yield* tui.renders("its item", () => selected()?.includes("band-dots") === true);
    }),
  );

  it.effect("keeps an Inbox answer whose Question closed, and does not send it", () =>
    Effect.gen(function* () {
      const { inbox, fleet } = asking();
      const tui = yield* open({ inbox, fleet });
      yield* tui.press("i");
      yield* tui.shows("For you");
      yield* tui.press("r");
      yield* tui.shows("answer alpha ›");
      yield* tui.press("red");
      yield* tui.shows("› red");
      yield* tui.update({ attention: [] });
      yield* tui.shows("no longer open › red");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("Nothing was sent.");
      expect(tui.text()).toContain("› red");
    }),
  );

  it.effect("does what Enter in the Fleet is set to", () =>
    Effect.gen(function* () {
      const tui = yield* open({ settings: { open: "attach" } });
      yield* tui.palette;
      yield* tui.type("reviewer");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["reviewer-1"]);
      expect(tui.visits).toEqual([]);
      yield* tui.renders(
        "its row selected",
        () => tui.selectedLine()?.includes("reviewer-1") === true,
      );
    }),
  );
});

describe("input at the palette", () => {
  it.effect("takes what one read holds after Ctrl+P, and leaks none of it", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      yield* tui.press(`${CTRL_P}qX`);
      yield* tui.renders("the query", () => queryOf(tui.lines())?.includes("› qX") === true);
      expect(tui.text()).not.toContain("Archive lead?");
      // Keys after the one that closes it go nowhere: `?` would open help, `X` ask to archive.
      yield* Effect.all([tui.press(KITTY_ESC), tui.press("?"), tui.press("X")]);
      yield* tui.closed();
      expect(tui.text()).not.toMatch(/╭─ Keys|Archive lead\?/);
      yield* tui.press(`${CTRL_P}reviewer-1\r`);
      yield* tui.shows("History of reviewer-1.");
    }),
  );

  it.effect("gives nothing beneath it the keys after it opens and closes in one read", () =>
    Effect.gen(function* () {
      const { source, sent } = sampleInbox();
      const tui = yield* open({ inbox: source, fleet: INBOX_SAMPLE, all: true });
      yield* tui.press("i");
      yield* tui.shows("Bash: vp test run");
      yield* tui.press("g");
      yield* tui.renders("the approval", () => tui.selectedLine()?.includes("■") === true);
      yield* tui.shows("y allow");
      yield* tui.press(`${CTRL_P}${CTRL_P}y`);
      yield* tui.palette;
      yield* tui.press(ESC);
      yield* tui.closed();
      expect(sent).toEqual([]);
    }),
  );

  it.effect("searches for a paste, its line breaks as spaces, and never runs it", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      yield* tui.palette;
      yield* tui.press("\u001B[200~reviewer-1\r\n\u001B[201~");
      yield* tui.renders(
        "the query",
        () => queryOf(tui.lines())?.includes("› reviewer-1") === true,
      );
      expect(tui.isOpen()).toBe(true);
      expect(tui.visits).toEqual([]);
    }),
  );

  it.effect("opens with a click on its hint, and closes with one outside it alone", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      const hint = tui.row("ctrl+p commands");
      yield* tui.move(hint.column, hint.row);
      yield* tui.renders("the hover", () => tui.rawRow("ctrl+p commands").includes("48;2;35"));
      yield* tui.click(hint.column, hint.row);
      yield* tui.renders("the palette", tui.isOpen);
      // Over a Thread's row, which the click must not open.
      yield* tui.click(1, 5);
      yield* tui.closed();
      expect(tui.visits).toEqual([]);
      expect(tui.selectedLine()).toContain("lead");
      yield* tui.click(hint.column, hint.row);
      yield* tui.renders("the palette", tui.isOpen);
      const band = tui.row("band-dots  problem");
      yield* tui.click(band.column, band.row);
      yield* tui.shows("History of band-dots.");
      // In Chat the same row opens it.
      const inChat = tui.row("ctrl+p commands");
      yield* tui.click(inChat.column, inChat.row);
      yield* tui.renders("the palette", tui.isOpen);
      const scope = tui.row("tab all projects");
      yield* tui.click(scope.column, scope.row);
      yield* tui.shows("tab regent");
    }),
  );

  it.effect("keeps its hint with the mouse off, and leaves a choice on an approval alone", () =>
    Effect.gen(function* () {
      const { inbox, fleet } = asking();
      const approval = raise("beta", "approval-pending", "approval:ap-9", 1);
      const tui = yield* open({ inbox, fleet: { ...fleet, attention: [approval] } });
      yield* tui.goTo("gamma");
      yield* tui.press("\u0014");
      yield* tui.shows("resume mouse");
      yield* tui.resize(20, 12);
      yield* tui.shows("^T mouse");
      expect(tui.lines().at(-1)).toMatch(/ctrl\+p$/);
      yield* tui.resize(80, 30);
      yield* tui.goTo("beta");
      yield* tui.press("\u0014");
      yield* tui.shows("resume mouse");
      expect(tui.lines().at(-1)).toMatch(/ctrl\+p commands$/);
      yield* tui.press("\u0014");
      yield* tui.shows("Allow Bash?");
      yield* tui.press("y");
      yield* tui.shows("confirm");
      yield* tui.press(CTRL_P);
      yield* tui.press(ESC);
      yield* tui.renders("the choice undone", () => !tui.text().includes("confirm"));
      expect(tui.isOpen()).toBe(false);
      expect(tui.sent).toEqual([]);
      yield* tui.palette;
    }),
  );

  it.effect("marks nothing read behind it", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const { inbox, fleet } = asking();
      const tui = yield* open({
        fleet,
        seenAfterMs: 0,
        inbox: {
          ...inbox,
          see: (ids) => {
            seen.push(...ids);
            return Promise.resolve();
          },
        },
      });
      yield* tui.goTo("beta");
      yield* tui.palette;
      const asked = raise("beta", "question-unanswered", "question-unanswered:q2", 1);
      yield* tui.update({ attention: [asked] });
      yield* tui.shows("↓ Show 1 new result");
      // Past the 100 ms that text must stay in sight to count as read.
      yield* realDeadline(200);
      expect(seen).toEqual([]);
    }),
  );

  it.effect("fits any size, and keeps the rows under its pointer through a resize", () =>
    Effect.gen(function* () {
      const tui = yield* open({ fleet: SAMPLE, size: [80, 30] });
      yield* tui.palette;
      yield* tui.type("band");
      for (const [columns, rows] of [
        [40, 12],
        [24, 7],
        [16, 5],
        [120, 40],
      ] as const) {
        yield* tui.resize(columns, rows);
        yield* tui.renders(`${columns} by ${rows}`, () => {
          const lines = tui.lines();
          return (
            lines.length === rows &&
            lines.every((line) => line.length <= columns) &&
            lines.some((line) => line.includes("› band")) &&
            lines.some((line) => line.includes("◌ band-dots"))
          );
        });
      }
      const row = tui.row("◌ band-dots  problem");
      yield* tui.click(row.column, row.row);
      yield* tui.shows("History of band-dots.");
      for (const columns of [60, 40, 28, 16]) {
        yield* tui.resize(columns, 12);
        yield* tui.renders("the hint", () => /ctrl\+p/.test(tui.lines().at(-1) ?? ""));
      }
    }),
  );

  it.effect("draws its marks in the theme's own colour", () =>
    Effect.gen(function* () {
      const tui = yield* open({ theme: { ...defaultTheme, fresh: { color: "yellow" } } });
      yield* tui.palette;
      yield* tui.update({
        attention: [
          ...SAMPLE.attention,
          raise("reviewer-1", "message-to-human", "message-to-human:m9", 1),
        ],
      });
      yield* tui.shows("↓ Show 1 new result");
      expect(tui.rawRow("↓ Show 1")).toContain("\u001B[33m");
    }),
  );
});
