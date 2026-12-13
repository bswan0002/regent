/**
 * The TUI's one binding table (#542): every key the TUI handles is in it, keys dispatch through it
 * by the selected row, and the footer's hints are read from it.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  BINDINGS,
  bindingFor,
  type Binding,
  type BindingContext,
  dispatch,
  type FleetActions,
  HELP_GROUPS,
  helpEntries,
  hintsFor,
  keyOf,
  type KeyName,
  type Selected,
  type View,
} from "../src/tui/bindings.ts";
import type { FleetThread, SettledRow, ThreadRow } from "../src/tui/fleetModel.ts";
import { type InboxRow, inboxRows, noDetails } from "../src/tui/inbox.ts";
import { APPROVAL, INBOX_SAMPLE } from "./tuiSample.ts";

const thread = (name: string, parent: string | null = null) =>
  ({ id: name, name, parent, archivedAt: null, settledAt: null }) as unknown as FleetThread;

const threadRow = (fields: Partial<ThreadRow> = {}): ThreadRow => ({
  kind: "thread",
  thread: thread("worker", "lead"),
  depth: 1,
  children: 2,
  collapsed: false,
  ...fields,
});

const settledRow = (fields: Partial<SettledRow> = {}): SettledRow => ({
  kind: "settled",
  key: "settled:alpha:lead",
  project: "alpha",
  parent: "lead",
  depth: 1,
  count: 2,
  collapsed: true,
  ...fields,
});

/** Nothing needs you, and the Daemon is there. */
const CALM: BindingContext = {
  everyProject: false,
  needsYou: false,
  lost: false,
  inbox: 0,
  showRead: false,
};
const LOST: BindingContext = { ...CALM, lost: true };

/** Runs a key on the fleet view and returns the actions it took, one line each. */
const press = (
  key: KeyName | undefined,
  selected: Selected | undefined,
  view: View = "fleet",
  context: BindingContext = CALM,
) => {
  const calls: Array<string> = [];
  const record =
    (name: string) =>
    (...args: ReadonlyArray<unknown>) =>
      void calls.push(
        [
          name,
          ...args.map((arg) =>
            typeof arg === "object" && arg !== null
              ? "kind" in arg
                ? rowName(arg as Selected)
                : "decision" in arg
                  ? Object.values(arg).join(":")
                  : (arg as FleetThread).name
              : String(arg),
          ),
        ].join(" "),
      );
  const actions: FleetActions = {
    quit: record("quit"),
    move: record("move"),
    scroll: record("scroll"),
    showSelection: record("showSelection"),
    toggleArchived: record("toggleArchived"),
    toggleScope: record("toggleScope"),
    select: record("select"),
    foldThread: record("foldThread"),
    foldSettled: record("foldSettled"),
    open: record("open"),
    native: record("native"),
    chat: record("chat"),
    peek: record("peek"),
    settle: record("settle"),
    unsettle: record("unsettle"),
    cancelWait: record("cancelWait"),
    refreshPullRequests: record("refreshPullRequests"),
    refreshShownPullRequests: record("refreshShownPullRequests"),
    openMenu: record("openMenu"),
    menuKey: record("menuKey"),
    closeMenu: record("closeMenu"),
    askArchive: record("askArchive"),
    answerArchive: record("answerArchive"),
    toggleHelp: record("toggleHelp"),
    scrollHelp: record("scrollHelp"),
    nextNeedingYou: record("nextNeedingYou"),
    selectEnd: record("selectEnd"),
    reconnect: record("reconnect"),
    showInbox: record("showInbox"),
    showFleet: record("showFleet"),
    markRead: record("markRead"),
    toggleRead: record("toggleRead"),
    answerApproval: record("answerApproval"),
    compose: record("compose"),
    resetBudget: record("resetBudget"),
    send: record("send"),
    cancelCompose: record("cancelCompose"),
  };
  dispatch(view, key, actions, selected, context);
  return calls;
};

const rowName = (row: Selected) =>
  row.kind === "thread"
    ? row.thread.name
    : row.kind === "item"
      ? `${row.what}:${row.name}`
      : row.key;

const ink = (fields: Partial<Parameters<typeof keyOf>[1]> = {}) =>
  ({
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    return: false,
    escape: false,
    ctrl: false,
    ...fields,
  }) as Parameters<typeof keyOf>[1];

describe("the binding table", () => {
  it("names Ink's keys", () => {
    expect(keyOf("", ink({ return: true }))).toBe("return");
    expect(keyOf("", ink({ escape: true }))).toBe("escape");
    expect(keyOf("c", ink({ ctrl: true }))).toBe("ctrl+c");
    expect(keyOf("", ink({ upArrow: true }))).toBe("up");
    expect(keyOf("", ink({ downArrow: true }))).toBe("down");
    expect(keyOf("", ink({ leftArrow: true }))).toBe("left");
    expect(keyOf("", ink({ rightArrow: true }))).toBe("right");
    expect(keyOf(" ", ink())).toBe("space");
    expect(keyOf("v", ink())).toBe("v");
  });

  it("takes Shift+Enter for no key, so it never sends where a line cannot be added (#872)", () => {
    expect(keyOf("", ink({ return: true, shift: true }))).toBeUndefined();
  });

  it("does not take modified keys, repeats or releases for an approval or confirmation", () => {
    for (const input of ["y", "Y", "d"]) {
      for (const key of [
        ink({ ctrl: true }),
        ink({ meta: true }),
        ink({ super: true }),
        ink({ hyper: true }),
        ink({ eventType: "repeat" }),
        ink({ eventType: "release" }),
      ])
        expect(keyOf(input, key)).toBeUndefined();
    }
    expect(keyOf("Y", ink({ shift: true }))).toBe("Y");
    expect(keyOf("y", ink())).toBe("y");
  });

  it("takes pasted text for no key, though it spells one", () => {
    for (const text of ["return", "escape", "ctrl+c", "space", "vs"]) {
      expect(keyOf(text, ink())).toBeUndefined();
      expect(press(keyOf(text, ink()), threadRow())).toEqual([]);
    }
  });

  it("binds every key the TUI handled before it, for the rows it handled them on", () => {
    const anywhere: ReadonlyArray<KeyName> = [
      "q",
      "escape",
      "ctrl+c",
      "up",
      "k",
      "down",
      "j",
      "a",
      "p",
    ];
    const onThread: ReadonlyArray<KeyName> = [
      "left",
      "h",
      "right",
      "l",
      "space",
      "return",
      "s",
      "u",
      "v",
    ];
    const onSettled: ReadonlyArray<KeyName> = ["left", "h", "right", "l", "space", "return"];
    for (const key of anywhere) {
      for (const selected of [undefined, threadRow(), settledRow()]) {
        expect(
          bindingFor("fleet", key, selected, CALM),
          `${key} on ${selected?.kind}`,
        ).toBeDefined();
      }
    }
    for (const key of onThread)
      expect(bindingFor("fleet", key, threadRow(), CALM), key).toBeDefined();
    for (const key of onSettled) {
      expect(bindingFor("fleet", key, settledRow(), CALM), key).toBeDefined();
    }
  });

  it("binds a Thread's keys to nothing on a fold line or with nothing selected", () => {
    for (const key of ["s", "u", "v"]) {
      expect(bindingFor("fleet", key, settledRow(), CALM)).toBeUndefined();
      expect(bindingFor("fleet", key, undefined, CALM)).toBeUndefined();
    }
    expect(bindingFor("fleet", "return", undefined, CALM)).toBeUndefined();
    expect(bindingFor("fleet", "x", threadRow(), CALM)).toBeUndefined();
  });

  it("runs what each key did on the selected row", () => {
    const row = threadRow();
    expect(press("q", undefined)).toEqual(["quit"]);
    expect(press("escape", row)).toEqual(["quit"]);
    expect(press("k", row)).toEqual(["move -1"]);
    expect(press("down", undefined)).toEqual(["move 1"]);
    expect(press("a", row)).toEqual(["toggleArchived"]);
    expect(press("p", row)).toEqual(["toggleScope"]);
    expect(press("return", row)).toEqual(["open worker"]);
    expect(press("v", row)).toEqual(["peek worker"]);
    expect(press("s", row)).toEqual(["settle worker"]);
    expect(press("u", row)).toEqual(["unsettle worker"]);
    // Every workspace's pull requests in the Fleet's scope, now, whatever row is selected.
    expect(press("R", row)).toEqual(["refreshShownPullRequests"]);
    expect(press("R", settledRow())).toEqual(["refreshShownPullRequests"]);
    expect(press("R", undefined)).toEqual(["refreshShownPullRequests"]);
  });

  it("folds a Thread, or goes to its parent", () => {
    expect(press("left", threadRow())).toEqual(["foldThread worker true"]);
    expect(press("h", threadRow({ collapsed: true }))).toEqual(["select lead"]);
    expect(press("left", threadRow({ children: 0, thread: thread("root") }))).toEqual([]);
    expect(press("right", threadRow({ collapsed: true }))).toEqual(["foldThread worker false"]);
    expect(press("l", threadRow())).toEqual([]);
    expect(press("space", threadRow())).toEqual(["foldThread worker true"]);
    expect(press("space", threadRow({ children: 0 }))).toEqual([]);
  });

  it("folds a settled line, or goes to its parent", () => {
    const key = "settled:alpha:lead";
    expect(press("left", settledRow({ collapsed: false }))).toEqual([`foldSettled ${key} true`]);
    expect(press("h", settledRow())).toEqual(["select lead"]);
    expect(press("left", settledRow({ parent: null }))).toEqual([]);
    expect(press("right", settledRow())).toEqual([`foldSettled ${key} false`]);
    expect(press("space", settledRow())).toEqual([`foldSettled ${key} false`]);
    expect(press("return", settledRow({ collapsed: false }))).toEqual([`foldSettled ${key} true`]);
  });

  it("opens help on ?, and in help closes it on ? or Esc, scrolls, and quits on q", () => {
    expect(press("?", threadRow())).toEqual(["toggleHelp"]);
    expect(press("?", undefined, "help")).toEqual(["toggleHelp"]);
    expect(press("escape", threadRow(), "help")).toEqual(["toggleHelp"]);
    expect(press("j", threadRow(), "help")).toEqual(["scrollHelp 1"]);
    expect(press("up", threadRow(), "help")).toEqual(["scrollHelp -1"]);
    expect(press("q", threadRow(), "help")).toEqual(["quit"]);
    expect(press("ctrl+c", threadRow(), "help")).toEqual(["quit"]);
    // Nothing else acts behind the overlay.
    for (const key of ["return", "s", "u", "v", "a", "p", "left", "space"]) {
      expect(press(key, threadRow(), "help"), key).toEqual([]);
    }
  });

  it("goes to the next or previous Thread that needs you on n and N, and the first or last row on g and G", () => {
    for (const selected of [undefined, threadRow(), settledRow()]) {
      expect(press("n", selected)).toEqual(["nextNeedingYou 1"]);
      expect(press("N", selected)).toEqual(["nextNeedingYou -1"]);
      expect(press("g", selected)).toEqual(["selectEnd first"]);
      expect(press("G", selected)).toEqual(["selectEnd last"]);
    }
  });

  it("reconnects on r only while the Daemon is lost", () => {
    expect(press("r", threadRow())).toEqual([]);
    expect(press("r", threadRow(), "fleet", LOST)).toEqual(["reconnect"]);
  });

  it("while the Daemon is lost, moves, folds, switches scope, and quits, but waits for it to act on a Thread", () => {
    const row = threadRow();
    for (const key of ["return", "v", "s", "u", "a"]) {
      expect(press(key, row, "fleet", LOST), key).toEqual([]);
    }
    // Showing a fold's Threads and switching the scope need no Daemon.
    expect(press("return", settledRow(), "fleet", LOST)).toEqual([
      "foldSettled settled:alpha:lead false",
    ]);
    expect(press("p", row, "fleet", LOST)).toEqual(["toggleScope"]);
    expect(press("j", row, "fleet", LOST)).toEqual(["move 1"]);
    expect(press("left", row, "fleet", LOST)).toEqual(["foldThread worker true"]);
    expect(press("n", row, "fleet", LOST)).toEqual(["nextNeedingYou 1"]);
    expect(press("?", row, "fleet", LOST)).toEqual(["toggleHelp"]);
    expect(press("q", row, "fleet", LOST)).toEqual(["quit"]);
  });

  it("scrolls the Fleet's tree with the page keys, and no other view (#868)", () => {
    expect(keyOf("", ink({ pageUp: true }))).toBe("pageup");
    expect(keyOf("", ink({ pageDown: true }))).toBe("pagedown");
    expect(keyOf("", ink({ home: true }))).toBe("home");
    expect(keyOf("", ink({ end: true }))).toBe("end");
    for (const key of ["pageup", "pagedown", "home", "end"]) {
      expect(press(key, threadRow())).toEqual([`scroll ${key}`]);
      expect(press(key, threadRow(), "fleet", LOST)).toEqual([`scroll ${key}`]);
      for (const view of ["inbox", "help", "menu", "compose", "confirm"] as const)
        expect(press(key, threadRow(), view)).toEqual([]);
    }
  });

  it("only shows a selection out of sight, on every key that would act on it (#868)", () => {
    const away = { ...CALM, outOfSight: true };
    const rows = [
      threadRow({
        thread: { ...thread("worker"), waits: [{ id: "w" }] } as unknown as FleetThread,
      }),
      settledRow(),
    ];
    const acts =
      /^(open|native|chat|peek|settle|unsettle|cancelWait|openMenu|askArchive|fold|select )/;
    for (const row of rows) {
      const keys = new Set(BINDINGS.flatMap((binding) => binding.keys));
      const acting = [...keys].filter((key) => press(key, row).some((call) => acts.test(call)));
      expect(acting.length).toBeGreaterThan(3);
      for (const key of acting) expect(press(key, row, "fleet", away)).toEqual(["showSelection"]);
      expect(hints(row, false, away)).toMatch(/^⏎ show selection \(show\) {2}p /);
    }
    expect(press("j", rows[0], "fleet", away)).toEqual(["move 1"]);
  });

  it("gives each binding the spec's priority", () => {
    const priorities = BINDINGS.map(
      (binding) => `${String(binding.view)} ${binding.hint}: ${binding.priority}`,
    );
    expect(priorities).toEqual([
      "fleet ⏎: 0",
      "fleet ⏎: 0",
      "fleet ⏎: 0",
      "fleet i: 0",
      "fleet o: 2",
      "fleet,inbox C: 1",
      "fleet v: 1",
      "fleet s: 2",
      "fleet u: 1",
      "fleet c: 2",
      "fleet m: undefined",
      "fleet X: undefined",
      "menu ↑↓: undefined",
      "menu ⏎: 0",
      "menu →: 1",
      "menu ←: undefined",
      "menu Esc: 0",
      "confirm y: 0",
      "confirm n: 0",
      "menu,confirm q: undefined",
      "fleet,inbox ↑↓: undefined",
      "fleet ←→: 4",
      "fleet n: 1",
      "fleet,inbox g: undefined",
      "fleet PgDn: undefined",
      "fleet End: undefined",
      "fleet p: 5",
      "fleet a: 6",
      "fleet R: 7",
      "inbox y: 1",
      "inbox Y: 1",
      "inbox d: 1",
      "inbox r: 1",
      "inbox x: 1",
      "inbox b: 1",
      "inbox v: 1",
      "inbox ⏎: 0",
      "inbox o: 2",
      "inbox i: 0",
      "inbox a: 6",
      "fleet,inbox r: 0",
      "fleet,inbox ?: undefined",
      "fleet,inbox q: 3",
      "compose ⏎: 0",
      "compose Esc: 0",
      "compose q: undefined",
      "help Esc: 0",
      "help ↑↓: undefined",
      "help q: undefined",
    ]);
  });
});

const hints = (selected: Selected | undefined, everyProject = false, context = CALM) =>
  hintsFor("fleet", selected, { ...context, everyProject })
    .map((hint) => `${hint.key} ${hint.label}${hint.short === undefined ? "" : ` (${hint.short})`}`)
    .join("  ");

describe("the footer's hints", () => {
  it("are those for the selected Thread, in table order", () => {
    expect(hints(threadRow())).toBe(
      "⏎ open  v peek  s settle  ←→ fold  p all projects (scope)  a archived  R refresh PRs (refresh)  q quit",
    );
  });

  it("say focus for an attached Thread, and this project when every project is shown", () => {
    const attached = threadRow({
      thread: { ...thread("worker", "lead"), mode: "attached" } as FleetThread,
    });
    expect(hints(attached, true)).toContain("⏎ focus");
    expect(hints(attached, true)).toContain("p this project (scope)");
  });

  it("offer unsettle, not settle, on a settled Thread, and fold only on a row with children", () => {
    const settled = threadRow({
      children: 0,
      thread: { ...thread("worker", "lead"), settledAt: "2026-01-01T00:00:00Z" } as FleetThread,
    });
    expect(hints(settled)).toBe(
      "⏎ open  v peek  u unsettle  p all projects (scope)  a archived  R refresh PRs (refresh)  q quit",
    );
  });

  it("offer show or hide on a fold line", () => {
    expect(hints(settledRow())).toBe(
      "⏎ show settled (show)  ←→ fold  p all projects (scope)  a archived  R refresh PRs (refresh)  q quit",
    );
    expect(hints(settledRow({ collapsed: false }))).toContain("⏎ hide settled (hide)");
  });

  it("offer n while a Thread needs you, short next !", () => {
    expect(hints(threadRow(), false, { ...CALM, needsYou: true })).toBe(
      "⏎ open  v peek  s settle  ←→ fold  n next needing you (next !)  p all projects (scope)  a archived  R refresh PRs (refresh)  q quit",
    );
  });

  it("offer only reconnecting and quitting while the Daemon is lost", () => {
    expect(hints(threadRow(), false, { ...LOST, needsYou: true })).toBe("r reconnect now  q quit");
  });

  it("with nothing selected, offer what needs no row", () => {
    expect(hints(undefined)).toBe(
      "p all projects (scope)  a archived  R refresh PRs (refresh)  q quit",
    );
  });

  it("in help, offer closing it", () => {
    expect(hintsFor("help", threadRow(), CALM)).toEqual([
      { key: "Esc", label: "close help", priority: 0 },
    ]);
  });
});

describe("the help's entries", () => {
  // The composer's own keys are in its footer, which shows only them; the spec's help has none.
  it("list every Fleet and Inbox binding, or one on the same key, or that names its key", () => {
    const entries = helpEntries();
    const hasHelpEntries = (view: Binding["view"]) => view !== "help" && view !== "compose";
    for (const binding of BINDINGS.filter((each) => hasHelpEntries(each.view))) {
      const listed =
        binding.help ??
        BINDINGS.find(
          (other) =>
            hasHelpEntries(other.view) &&
            other.help !== undefined &&
            (other.keys.some((key) => binding.keys.includes(key)) ||
              other.help.keys.split(/\s+/).includes(binding.hint)),
        )?.help;
      expect(listed, binding.hint).toBeDefined();
      expect(entries).toContain(listed);
    }
  });

  it("fall in the spec's groups, in its order", () => {
    expect(
      HELP_GROUPS.map((group) =>
        [
          group,
          ...helpEntries()
            .filter((each) => each.group === group)
            .map((each) => each.keys),
        ].join(": "),
      ),
    ).toEqual([
      "Move: ↑↓ jk: ←→ hl: n  N: g  G: Pg↑↓: Home",
      "Act on the selected Thread: ⏎: o: C: v: s: u: c: m: X",
      "Menu: ↑↓ jk: ⏎: → ←: Esc",
      "View: p: a: R: r: ?: q Esc",
      "Inbox: i Tab: y  Y: d: r: x: b: ⏎: o: a",
    ]);
  });
});

/** The sample Inbox's rows, by what each is: an approval, a Message, a problem. */
const items = inboxRows({
  attention: INBOX_SAMPLE.attention,
  threads: INBOX_SAMPLE.threads,
  details: noDetails,
  showRead: false,
  project: null,
});
const itemOf = (what: InboxRow["what"]) => items.find((row) => row.what === what)!;
const IN_INBOX: BindingContext = {
  ...CALM,
  inbox: items.length,
  approvals: new Map([[APPROVAL.id, APPROVAL]]),
};

const inboxHints = (selected: InboxRow, context = IN_INBOX, view: "inbox" | "compose" = "inbox") =>
  hintsFor(view, selected, context)
    .map((hint) => `${hint.key} ${hint.label}${hint.short === undefined ? "" : ` (${hint.short})`}`)
    .join("  ");

describe("the Inbox's bindings", () => {
  it("switch views on i and Tab, at the selected Thread's items", () => {
    expect(keyOf("\t", { ...ink(), tab: true })).toBe("tab");
    expect(press("i", threadRow(), "fleet", IN_INBOX)).toEqual(["showInbox worker"]);
    expect(press("tab", settledRow(), "fleet", IN_INBOX)).toEqual(["showInbox null"]);
    expect(press("i", itemOf("message"), "inbox", IN_INBOX)).toEqual(["showFleet"]);
    expect(press("tab", itemOf("approval"), "inbox", IN_INBOX)).toEqual(["showFleet"]);
    // Switching needs no Daemon.
    expect(press("i", threadRow(), "fleet", { ...IN_INBOX, lost: true })).toEqual([
      "showInbox worker",
    ]);
  });

  it("hint i inbox N in the Fleet only while an item is open", () => {
    expect(hints(threadRow(), false, IN_INBOX)).toMatch(/^⏎ open {2}i inbox 6 {2}v peek/);
    expect(hints(threadRow())).not.toContain("inbox");
  });

  it("mark only an unread Message read, open the item's Thread, and peek at it", () => {
    expect(press("x", itemOf("message"), "inbox", IN_INBOX)).toEqual(["markRead message:lead"]);
    expect(press("x", itemOf("approval"), "inbox", IN_INBOX)).toEqual([]);
    expect(press("x", { ...itemOf("message"), item: null }, "inbox", IN_INBOX)).toEqual([]);
    expect(press("o", itemOf("approval"), "inbox", IN_INBOX)).toEqual(["native fix-peek-scroll"]);
    expect(press("v", itemOf("failure"), "inbox", IN_INBOX)).toEqual(["peek band-dots"]);
    expect(press("v", itemOf("message"), "inbox", IN_INBOX)).toEqual(["peek lead"]);
    expect(press("return", itemOf("message"), "inbox", IN_INBOX)).toEqual(["open lead"]);
    expect(press("C", itemOf("question"), "inbox", IN_INBOX)).toEqual([
      "chat " + itemOf("question").thread!.name,
    ]);
    expect(press("o", { ...itemOf("failure"), thread: null }, "inbox", IN_INBOX)).toEqual([]);
    expect(press("a", itemOf("failure"), "inbox", IN_INBOX)).toEqual(["toggleRead"]);
    expect(press("down", itemOf("failure"), "inbox", IN_INBOX)).toEqual(["move 1"]);
    expect(press("G", itemOf("failure"), "inbox", IN_INBOX)).toEqual(["selectEnd last"]);
    // The Fleet's keys do nothing here.
    for (const key of ["s", "u", "p", "n", "left"]) {
      expect(press(key, itemOf("message"), "inbox", IN_INBOX), key).toEqual([]);
    }
  });

  it("allow only the pending approval the selected item names", () => {
    const row = itemOf("approval");
    for (const value of [
      null,
      { ...APPROVAL, id: "other" },
      { ...APPROVAL, threadId: "other" },
      { ...APPROVAL, status: "approved" as const },
    ]) {
      const context = { ...IN_INBOX, approvals: new Map([[APPROVAL.id, value]]) };
      expect(press("y", row, "inbox", context)).toEqual([]);
      expect(press("Y", row, "inbox", context)).toEqual([]);
      expect(inboxHints(row, context)).not.toContain("allow");
      expect(press("d", row, "inbox", context)).toEqual(["compose approval:fix-peek-scroll deny"]);
    }
  });

  it("points to Chat for review when the approval does not fit in the Inbox", () => {
    const row = itemOf("approval");
    const clipped = { ...CALM, inbox: 1 };
    expect(inboxHints(row, { ...clipped, open: "chat" })).toContain("⏎ review");
    expect(inboxHints(row, { ...clipped, open: "peek" })).toContain("C review");
    expect(inboxHints(row, { ...IN_INBOX, open: "chat" })).toContain("⏎ chat");
  });

  it("answer an approval on y, Y, and d, never n", () => {
    const approval = itemOf("approval");
    expect(press("y", approval, "inbox", IN_INBOX)).toEqual([
      "answerApproval approval:fix-peek-scroll allow:once",
    ]);
    expect(press("Y", approval, "inbox", IN_INBOX)).toEqual([
      "answerApproval approval:fix-peek-scroll allow:session",
    ]);
    expect(press("d", approval, "inbox", IN_INBOX)).toEqual([
      "compose approval:fix-peek-scroll deny",
    ]);
    expect(press("n", approval, "inbox", IN_INBOX)).toEqual([]);
    // An approval is answered, not replied to; only an approval is allowed or denied.
    expect(press("r", approval, "inbox", IN_INBOX)).toEqual([]);
    for (const key of ["y", "Y", "d", "b"]) {
      expect(press(key, itemOf("message"), "inbox", IN_INBOX), key).toEqual([]);
    }
    // An approval whose id the Daemon didn't name can't be answered.
    expect(press("y", { ...approval, approvalId: null }, "inbox", IN_INBOX)).toEqual([]);
  });

  it("open the composer on r: an answer, a reply, or a Message to the item's Thread", () => {
    expect(press("r", itemOf("question"), "inbox", IN_INBOX)).toEqual([
      "compose question:style-pass answer",
    ]);
    expect(press("r", itemOf("message"), "inbox", IN_INBOX)).toEqual([
      "compose message:lead reply",
    ]);
    expect(press("r", itemOf("budget"), "inbox", IN_INBOX)).toEqual([
      "compose budget:style-pass message",
    ]);
    expect(press("r", itemOf("failure"), "inbox", IN_INBOX)).toEqual([
      "compose failure:band-dots message",
    ]);
    // An item about no Thread has nobody to message.
    expect(press("r", { ...itemOf("failure"), threadId: null }, "inbox", IN_INBOX)).toEqual([]);
    // While the Daemon is lost, r reconnects.
    expect(press("r", itemOf("message"), "inbox", { ...IN_INBOX, lost: true })).toEqual([
      "reconnect",
    ]);
  });

  it("reset a spent Wake budget on b", () => {
    expect(press("b", itemOf("budget"), "inbox", IN_INBOX)).toEqual([
      "resetBudget budget:style-pass",
    ]);
    expect(press("b", itemOf("failure"), "inbox", IN_INBOX)).toEqual([]);
  });

  it("send on ⏎ and cancel on Esc in the composer, whose footer shows only those", () => {
    const message = itemOf("message");
    expect(press("return", message, "compose", IN_INBOX)).toEqual(["send"]);
    expect(press("escape", message, "compose", IN_INBOX)).toEqual(["cancelCompose"]);
    expect(press("ctrl+c", message, "compose", IN_INBOX)).toEqual(["quit"]);
    // Every other key is text: the composer view binds none of them.
    for (const key of ["q", "y", "r", "i", "x", "?", "down"]) {
      expect(press(key, message, "compose", IN_INBOX), key).toEqual([]);
    }
    expect(inboxHints(message, IN_INBOX, "compose")).toBe("⏎ send  Esc cancel");
    // Esc still cancels while the Daemon is lost; ⏎ waits for it.
    expect(inboxHints(message, { ...IN_INBOX, lost: true }, "compose")).toBe("Esc cancel");
    expect(press("return", message, "compose", { ...IN_INBOX, lost: true })).toEqual([]);
  });

  it("hint the keys for the selected item's kind", () => {
    expect(inboxHints(itemOf("approval"))).toBe(
      "y allow  Y allow for session (session)  d deny  o open Thread (open)  i fleet  a read Messages (read)  q quit",
    );
    expect(inboxHints(itemOf("question"))).toBe(
      "r answer (answer)  o open Thread (open)  i fleet  a read Messages (read)  q quit",
    );
    expect(inboxHints(itemOf("message"))).toBe(
      "r reply (reply)  x mark read (read)  o open Thread (open)  i fleet  a read Messages (read)  q quit",
    );
    expect(inboxHints(itemOf("budget"))).toBe(
      "r message Thread (message)  b reset budget (reset)  v peek  o open Thread (open)  i fleet  a read Messages (read)  q quit",
    );
    expect(inboxHints(itemOf("failure"))).toBe(
      "r message Thread (message)  v peek  o open Thread (open)  i fleet  a read Messages (read)  q quit",
    );
    expect(inboxHints(itemOf("failure"), { ...IN_INBOX, showRead: true })).toContain(
      "a hide read (hide read)",
    );
    expect(
      hintsFor("inbox", itemOf("message"), IN_INBOX)
        .filter((hint) => hint.forItem === true)
        .map((hint) => hint.key),
    ).toEqual(["r", "x"]);
    // The pane lists an approval's keys with their own labels.
    expect(
      hintsFor("inbox", itemOf("approval"), IN_INBOX)
        .filter((hint) => hint.forItem === true)
        .map((hint) => `${hint.key} ${hint.itemLabel ?? hint.label}`),
    ).toEqual(["y allow", "Y for session", "d deny"]);
  });
});
