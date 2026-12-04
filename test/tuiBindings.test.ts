/**
 * The TUI's one binding table (#542): every key the TUI handles is in it, keys dispatch through it
 * by the selected row, and the footer's hints are read from it.
 */
import { describe, expect, it } from "@effect/vitest";
import { render } from "ink-testing-library";
import { createElement } from "react";
import {
  BINDINGS,
  bindingFor,
  dispatch,
  type FleetActions,
  footerBindings,
  hintText,
  keyOf,
  type KeyName,
  type Selected,
} from "../src/tui/bindings.ts";
import type { FleetThread, SettledRow, ThreadRow } from "../src/tui/fleetModel.ts";
import { Footer } from "../src/tui/footer.ts";

const thread = (name: string, parent: string | null = null) =>
  ({ id: name, name, parent }) as unknown as FleetThread;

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
  key: "settled:alpha/lead",
  project: "alpha",
  parent: "lead",
  depth: 1,
  count: 2,
  collapsed: true,
  ...fields,
});

/** Runs a key on the fleet view and returns the actions it took, one line each. */
const press = (key: KeyName | undefined, selected: Selected | undefined) => {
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
                : (arg as FleetThread).name
              : String(arg),
          ),
        ].join(" "),
      );
  const actions: FleetActions = {
    quit: record("quit"),
    move: record("move"),
    toggleArchived: record("toggleArchived"),
    toggleScope: record("toggleScope"),
    select: record("select"),
    foldThread: record("foldThread"),
    foldSettled: record("foldSettled"),
    open: record("open"),
    peek: record("peek"),
    settle: record("settle"),
    unsettle: record("unsettle"),
  };
  dispatch("fleet", key, actions, selected);
  return calls;
};

const rowName = (row: Selected) => (row.kind === "thread" ? row.thread.name : row.key);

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
        expect(bindingFor("fleet", key, selected), `${key} on ${selected?.kind}`).toBeDefined();
      }
    }
    for (const key of onThread) expect(bindingFor("fleet", key, threadRow()), key).toBeDefined();
    for (const key of onSettled) {
      expect(bindingFor("fleet", key, settledRow()), key).toBeDefined();
    }
  });

  it("binds a Thread's keys to nothing on a fold line or with nothing selected", () => {
    for (const key of ["s", "u", "v"]) {
      expect(bindingFor("fleet", key, settledRow())).toBeUndefined();
      expect(bindingFor("fleet", key, undefined)).toBeUndefined();
    }
    expect(bindingFor("fleet", "return", undefined)).toBeUndefined();
    expect(bindingFor("fleet", "x", threadRow())).toBeUndefined();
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
    const key = "settled:alpha/lead";
    expect(press("left", settledRow({ collapsed: false }))).toEqual([`foldSettled ${key} true`]);
    expect(press("h", settledRow())).toEqual(["select lead"]);
    expect(press("left", settledRow({ parent: null }))).toEqual([]);
    expect(press("right", settledRow())).toEqual([`foldSettled ${key} false`]);
    expect(press("space", settledRow())).toEqual([`foldSettled ${key} false`]);
    expect(press("return", settledRow({ collapsed: false }))).toEqual([`foldSettled ${key} true`]);
  });

  it("hints today's footer bindings, in table order, as the footer read before", () => {
    expect(hintText(footerBindings("fleet"))).toBe(
      "⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space fold  a archived  p scope  q quit",
    );
  });

  it("gives each binding the spec's priority", () => {
    const priorities = BINDINGS.map(
      (binding) => `${binding.hint} ${binding.label}: ${binding.priority}`,
    );
    expect(priorities).toEqual([
      "⏎ open: 0",
      "⏎ show settled: 0",
      "v peek: 1",
      "s settle: 2",
      "u unsettle: 1",
      "↑↓ move: undefined",
      "←→ space fold: 4",
      "a archived: 6",
      "p scope: 5",
      "q quit: 3",
    ]);
  });

  it("builds the footer's hints from the table", () => {
    const element = createElement(Footer, { attention: 2, narrow: false, columns: 200 });
    const footer = render(element);
    Object.defineProperty(footer.stdout, "columns", { value: 200, configurable: true });
    footer.rerender(element);
    expect(footer.lastFrame()).toBe(`Attention: 2 open  ·  ${hintText(footerBindings("fleet"))}`);
    footer.unmount();
  });
});
