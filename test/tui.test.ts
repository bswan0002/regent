/**
 * `regent tui` (#54), rendered with Ink's test renderer against a real in-process Daemon's
 * `fleet` stream, with keys typed into it and Peek splits recorded by the fake Rex executor.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Leaves an untracked file in a real worktree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { App } from "../src/tui/App.ts";
import { connectionFeed } from "../src/tui/feed.ts";
import { peekInRex } from "../src/tui/peek.ts";
import { makeFakeLayout } from "./attachFixture.ts";
import { type DelegateFixture, piTurn, setupDelegate } from "./delegateFixture.ts";
import { waitFor } from "./probe.ts";

const KEYS = { down: "\u001B[B", up: "\u001B[A", left: "\u001B[D", right: "\u001B[C", enter: "\r" };
const OPENED_AT_CLOCK = Date.parse("2026-01-01T00:00:00Z");

/** The frame without the ANSI styling Ink may add. */
const plain = (frame: string | undefined) => (frame ?? "").replace(/\u001B\[[0-9;]*m/g, "");

/** `regent tui` on the fixture's Daemon, unmounted when the scope closes. */
const renderTui = (fixture: DelegateFixture) =>
  Effect.gen(function* () {
    const rex = makeFakeLayout();
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        render(
          createElement(App, {
            feed: connectionFeed(fixture.subscribe),
            peek: peekInRex({
              rex: rex.layout,
              anchor: "block:tui",
              regent: ["node", "regent.ts"],
              cwd: fixture.alpha,
            }),
            now: () => OPENED_AT_CLOCK,
            refreshMs: 0,
          }),
        ),
      ),
      (app) => Effect.sync(() => app.unmount()),
    );
    const frame = () => plain(app.lastFrame());
    /** The frame's line for a Thread, by name. */
    const row = (name: string) =>
      frame()
        .split("\n")
        .find(
          (line) =>
            line
              .slice(2)
              .replace(/^[\s▾▸]+/, "")
              .split(/\s+/)[0] === name,
        );
    const press = (key: string) => Effect.sync(() => app.stdin.write(key));
    return { app, rex, frame, row, press };
  });

describe("regent tui", () => {
  it.effect("shows a live tree that follows a Delegate, its Reply, and an archive", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent, pi } = fixture;
      const lead = yield* regent.create("lead");
      const leadProcess = yield* fixture.wake(pi, lead.id);
      const link = yield* fixture.linkOf(leadProcess);
      const tui = yield* renderTui(fixture);
      yield* waitFor(() => tui.row("lead") !== undefined);
      expect(tui.frame()).toContain("regent fleet · all Projects");
      expect(tui.frame()).toContain("alpha (1)");
      expect(tui.frame()).toContain("Attention: 0 open");

      yield* link.delegate({ task: "Count the files.\nThen report." });
      yield* piTurn(leadProcess, "Delegated.");
      const child = yield* regent.show("general-1");
      const childProcess = yield* fixture.processOf(pi, child.id);
      yield* waitFor(() => childProcess.prompts.length === 1);
      yield* waitFor(
        () =>
          tui.row("general-1")?.includes("Count the files. · ") === true &&
          tui.row("lead")?.includes("waiting") === true,
      );
      const lines = tui.frame().split("\n");
      const leadLine = lines.findIndex((line) => line.includes("lead "));
      // The Child is indented under its Parent, which shows it can collapse.
      expect(lines[leadLine]).toMatch(/^› ▾ lead\s+general\s+pi\s+headless\s+waiting\s+0$/);
      expect(lines[leadLine + 1]).toMatch(
        /^ {4}  general-1\s+general\s+pi\s+headless\s+\S+\s+\d+\s+Count the files\. · \S+ from lead$/,
      );

      yield* piTurn(childProcess, "There are 42.");
      yield* waitFor(
        () =>
          tui.row("lead")?.includes("waiting") === false &&
          tui.row("general-1")?.includes("Count the files.") === false,
      );

      yield* regent.archive(child.id);
      yield* waitFor(() => tui.row("general-1") === undefined);
      expect(tui.row("lead")).toMatch(/^› {3}lead\s/);
    }).pipe(Effect.scoped),
  );

  it.effect("moves, collapses, toggles archived, filters by Project, and opens Peek on Enter", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent } = fixture;
      const lead = yield* regent.create("lead");
      const started = yield* regent.delegate({ task: "Look around.", name: "scout" }, lead.id);
      const tui = yield* renderTui(fixture);
      yield* waitFor(() => tui.row("scout") !== undefined);

      // Down selects the Child; Enter opens Peek on it beside the TUI.
      yield* tui.press(KEYS.down);
      yield* waitFor(() => tui.row("scout")?.startsWith("›") === true);
      yield* tui.press(KEYS.enter);
      yield* waitFor(() => tui.rex.splits.length === 1);
      expect(tui.rex.splits[0]).toEqual({
        anchor: "block:tui",
        argv: ["node", "regent.ts", "peek", started.thread.id],
        cwd: fixture.alpha,
        label: "peek scout",
      });
      yield* waitFor(() => tui.frame().includes("Peek on scout opened beside."));

      // Left on a Child selects its Parent; left again collapses the Parent's subtree.
      yield* tui.press(KEYS.left);
      yield* waitFor(() => tui.row("lead")?.startsWith("›") === true);
      yield* tui.press(KEYS.left);
      yield* waitFor(() => tui.row("scout") === undefined);
      expect(tui.row("lead")).toMatch(/^› ▸ lead \(\+1\)/);
      yield* tui.press(KEYS.right);
      yield* waitFor(() => tui.row("scout") !== undefined);

      // Archived Threads are hidden until `a` shows them.
      yield* regent.archive(started.thread.id);
      yield* waitFor(() => tui.row("scout") === undefined);
      yield* tui.press("a");
      yield* waitFor(() => tui.row("scout")?.includes("archived") === true);
      expect(tui.frame()).toContain("archived shown");

      // `p` steps through the Projects, then back to all of them.
      yield* tui.press("p");
      yield* waitFor(() => tui.frame().includes("regent fleet · Project alpha"));
      yield* tui.press("p");
      yield* waitFor(() => tui.frame().includes("regent fleet · all Projects"));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps an archived Thread whose Workspace was kept in sight, with its branch and marker",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ git: true });
        const { regent } = fixture;
        const started = yield* regent.delegate({
          task: "Work in your own checkout.",
          isolation: "isolated",
          name: "impl",
        });
        const settled = yield* regent.settled(started.thread.id);
        const tui = yield* renderTui(fixture);
        yield* waitFor(() => tui.row("impl")?.includes("regent/impl") === true);

        NodeFS.writeFileSync(NodePath.join(settled.path, "scratch.txt"), "unsaved\n");
        yield* regent.archive(started.thread.id);
        // Archived Threads are hidden, but this one waits on Ben, so its row stays.
        yield* waitFor(() => tui.row("impl")?.includes("(kept)") === true);
        // Two items: the kept Workspace, and Ben's failed Request (archiving fails it).
        expect(tui.frame()).toContain("Attention: 2 open");
        expect(tui.row("impl")).toMatch(/\sarchived\s.*regent\/impl \(kept\)\s+!2$/);
      }).pipe(Effect.scoped),
  );

  it.effect("counts the open Attention items in the footer and marks their Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent, pi } = fixture;
      const tui = yield* renderTui(fixture);
      yield* waitFor(() => tui.frame().includes("No Threads."));
      const started = yield* regent.delegate({ task: "Say hi." });
      const childProcess = yield* fixture.processOf(pi, started.thread.id);
      yield* waitFor(() => childProcess.prompts.length === 1);
      yield* piTurn(childProcess, "hi");
      // Its Reply to Ben opens a message-to-ben item.
      // The footer and the Thread's mark can land in separate frames, so wait for both.
      yield* waitFor(
        () => tui.frame().includes("Attention: 1 open") && /\s!1$/.test(tui.row("general-1") ?? ""),
      );
    }).pipe(Effect.scoped),
  );
});
