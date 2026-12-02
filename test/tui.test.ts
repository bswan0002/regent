/**
 * `regent tui` (#54, #161), rendered with Ink's test renderer against a real in-process Daemon's
 * `fleet` stream, with keys typed into it, Attaches dispatched over the socket, and Layout opens,
 * focuses, and Peeks recorded by the fake Rex executor.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Leaves an untracked file in a real worktree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { type AttachResult, ThreadAttach } from "../src/attach/operations.ts";
import type { CallError } from "../src/client/DaemonClient.ts";
import type { PayloadOf } from "../src/engine/Operation.ts";
import { App } from "../src/tui/App.ts";
import { attachFromTui } from "../src/tui/attach.ts";
import { connectionFeed } from "../src/tui/feed.ts";
import { peekFromTui } from "../src/tui/peek.ts";
import { setupAttach } from "./attachFixture.ts";
import type { FakeLayout } from "./fakeLayout.ts";
import { piTurn, setupDelegate } from "./delegateFixture.ts";
import { eventually, waitFor } from "./probe.ts";
import { makeWorld } from "./world.ts";

const KEYS = { down: "\u001B[B", up: "\u001B[A", left: "\u001B[D", right: "\u001B[C", enter: "\r" };
const OPENED_AT_CLOCK = Date.parse("2026-01-01T00:00:00Z");
const PI_PROJECT = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n`;

/** The frame without the ANSI styling Ink may add. */
const plain = (frame: string | undefined) => (frame ?? "").replace(/\u001B\[[0-9;]*m/g, "");

const PROGRAM_STATUS = /^\u001B\]7501;([^\u001B]*)\u001B\\$/;

/** A Program Status report written to stdout, as "blocked question regent: msg" or "clear". */
const readProgramStatus = (written: string) => {
  const pairs = new Map(
    PROGRAM_STATUS.exec(written)![1]!
      .split(":")
      .map((pair) => pair.split("=", 2) as [string, string]),
  );
  if (pairs.get("state") === "clear") return "clear";
  const msg = Buffer.from(pairs.get("msg") ?? "", "base64").toString("utf8");
  return `${pairs.get("state")} ${pairs.get("kind")} ${pairs.get("app")}: ${msg}`;
};

/** What the TUI needs of a test world: its socket, and the fake Rex executor. */
interface TuiWorld {
  readonly subscribe: Parameters<typeof connectionFeed>[0];
  readonly dispatch: (
    operation: typeof ThreadAttach,
    payload: PayloadOf<typeof ThreadAttach>,
    threadId: string,
  ) => Effect.Effect<AttachResult, CallError>;
  readonly layout: FakeLayout;
  /** Where `config.toml`, and so `peek_layout`, is read from. */
  readonly configDir: string;
}

interface TuiOptions {
  /** The TUI's own Project (`--project`, or the cwd's); null outside any. */
  readonly home?: string | null;
  /** `--all`. */
  readonly all?: boolean;
  /** The terminal's width. */
  readonly columns?: number;
  /** The TUI's own Rex block; null outside Rex. */
  readonly block?: string | null;
}

/**
 * `regent tui` on the world's Daemon, in Rex block `block:tui` unless `block` says otherwise,
 * unmounted when the scope closes.
 */
const renderTui = (world: TuiWorld, options: TuiOptions = {}) =>
  Effect.gen(function* () {
    const rex = world.layout;
    const block = options.block === undefined ? "block:tui" : (options.block ?? undefined);
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        render(
          createElement(App, {
            feed: connectionFeed(world.subscribe),
            attach: attachFromTui({
              dispatch: (threadId, payload) => world.dispatch(ThreadAttach, payload, threadId),
              origin: block,
            }),
            peek: peekFromTui({
              rex: rex.layout,
              origin: block,
              regent: ["node", "regent.ts"],
              configDir: world.configDir,
            }),
            home: options.home === undefined ? "alpha" : options.home,
            all: options.all ?? false,
            now: () => OPENED_AT_CLOCK,
            refreshMs: 0,
          }),
        ),
      ),
      (app) => Effect.sync(() => app.unmount()),
    );
    const resize = (columns: number) =>
      Effect.sync(() => {
        Object.defineProperty(app.stdout, "columns", { value: columns, configurable: true });
        app.stdout.emit("resize");
      });
    if (options.columns !== undefined) yield* resize(options.columns);
    /** Every write to stdout, Ink's frames and the escapes written beside them. */
    const written = () => app.stdout.frames as ReadonlyArray<string>;
    // A Program Status report is written beside Ink's frames, not as one.
    const frame = () => plain(written().findLast((write) => !PROGRAM_STATUS.test(write)));
    /** The Program Status reports written so far, read by `readProgramStatus`. */
    const statuses = () =>
      written()
        .filter((write) => PROGRAM_STATUS.test(write))
        .map(readProgramStatus);
    const lines = () => frame().split("\n");
    /** The frame's words, as wrapped lines read on. */
    const text = () => lines().join(" ");
    /** The frame's line for a Thread, by name. */
    const row = (name: string) =>
      lines().find(
        (line) =>
          line
            .slice(2)
            .replace(/^[\s▾▸]+/, "")
            .split(/\s+/)[0] === name,
      );
    const press = (key: string) => Effect.sync(() => app.stdin.write(key));
    return { app, rex, written, frame, lines, text, row, press, resize, statuses };
  });

describe("regent tui", () => {
  it.effect("shows a live tree that follows a Delegate, its Reply, and an archive", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent, pi } = fixture;
      const lead = yield* regent.create("lead");
      const leadProcess = yield* fixture.wake(pi, lead.id);
      const link = yield* fixture.linkOf(leadProcess);
      const tui = yield* renderTui(fixture, { home: null });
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

  it.effect("moves, collapses, toggles archived, and opens Peek on v", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent } = fixture;
      const lead = yield* regent.create("lead");
      const started = yield* regent.delegate({ task: "Look around.", name: "scout" }, lead.id);
      const tui = yield* renderTui(fixture);
      yield* waitFor(() => tui.row("scout") !== undefined);

      // Down selects the Child; `v` opens Peek on it, floating over the TUI's tab.
      yield* tui.press(KEYS.down);
      yield* waitFor(() => tui.row("scout")?.startsWith("›") === true);
      yield* tui.press("v");
      yield* waitFor(() => tui.rex.peeks.length === 1);
      expect(tui.rex.peeks[0]).toEqual({
        request: {
          version: 1,
          thread: { id: started.thread.id, name: "scout" },
          project: {
            name: "alpha",
            root: NodeFS.realpathSync(fixture.alpha),
            rexSession: "alpha",
          },
          cwd: started.thread.cwd,
          origin: { block: "block:tui" },
          command: ["node", "regent.ts", "peek", started.thread.id],
        },
        layout: undefined,
      });
      yield* waitFor(() => tui.frame().includes("Peek on scout opened."));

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

  it.effect(
    "reports Rex Program Status blocked while Attention items are open in its scope, and clears it",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT, beta: PI_PROJECT } });
        const create = (project: string, name: string) =>
          world.dispatch("thread.create", { project, name });
        const linkTo = (threadId: string) =>
          Effect.flatMap(world.wake(world.pi, threadId), (process) => world.linkOf(process));
        const ours = yield* linkTo((yield* create("alpha", "ours")).id);
        const theirs = yield* linkTo((yield* create("beta", "theirs")).id);
        const readInboxFrom = (from: string) =>
          Effect.gen(function* () {
            const { messages } = yield* world.query("ben.inbox", {});
            const read = messages.filter((message) => message.from === from).slice(0, 1);
            yield* world.dispatch("ben.inbox.read", { messageIds: read.map((m) => m.id) });
          });

        // An item in another Project is outside the TUI's scope, so it reports nothing.
        yield* theirs.send({ to: "ben", body: "Not yours." });
        yield* eventually(world.regent.attention(), (items) => items.length === 1);
        const tui = yield* renderTui(world, { home: "alpha" });
        yield* waitFor(() => tui.frame().includes("Attention: 0 open"));
        expect(tui.statuses()).toEqual([]);

        yield* ours.send({ to: "ben", body: "A question." });
        yield* waitFor(() => tui.statuses().length === 1);
        expect(tui.written()).toContain(
          `\u001B]7501;state=blocked:kind=question:app=regent:msg=${Buffer.from("1 needs you").toString("base64")}\u001B\\`,
        );
        yield* ours.send({ to: "ben", body: "Another." });
        yield* waitFor(() => tui.statuses().length === 2);
        expect(tui.statuses()).toEqual([
          "blocked question regent: 1 needs you",
          "blocked question regent: 2 need you",
        ]);

        // Every Project's items count once every Project is shown; reloading the fleet to show
        // archived Threads reports nothing new.
        yield* tui.press("p");
        yield* waitFor(() => tui.statuses().length === 3);
        yield* tui.press("p");
        yield* waitFor(() => tui.statuses().length === 4);
        const beforeReload = tui.written().length;
        yield* tui.press("a");
        yield* waitFor(() =>
          tui
            .written()
            .slice(beforeReload)
            .some((write) => plain(write).includes("Connecting…")),
        );
        yield* waitFor(() => tui.frame().includes("Attention: 2 open"));
        expect(tui.statuses().slice(2)).toEqual([
          "blocked question regent: 3 need you",
          "blocked question regent: 2 need you",
        ]);

        // Reading the Messages resolves their items; the last one clears the status.
        yield* readInboxFrom("alpha/ours");
        yield* waitFor(() => tui.statuses().length === 5);
        yield* readInboxFrom("alpha/ours");
        yield* waitFor(() => tui.statuses().length === 6);
        expect(tui.statuses().slice(4)).toEqual(["blocked question regent: 1 needs you", "clear"]);

        // Quitting clears an open status, as does an unmount, Ink's exit on a signal.
        yield* ours.send({ to: "ben", body: "One more." });
        yield* waitFor(() => tui.statuses().length === 7);
        yield* tui.press("q");
        yield* waitFor(() => tui.statuses().length === 8);
        expect(tui.statuses().at(-1)).toBe("clear");
        const other = yield* renderTui(world, { home: "alpha" });
        yield* waitFor(() => other.statuses().length === 1);
        other.app.unmount();
        expect(other.statuses()).toEqual(["blocked question regent: 1 needs you", "clear"]);
      }).pipe(Effect.scoped),
  );

  it.effect("shows its own Project, and p switches between it and every Project", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT, beta: PI_PROJECT } });
      const create = (project: string, name: string) =>
        world.dispatch("thread.create", { project, name, born: "headless" });
      yield* create("alpha", "ours");
      yield* create("beta", "theirs");
      const tui = yield* renderTui(world, { home: "alpha" });
      yield* waitFor(() => tui.row("ours") !== undefined);
      expect(tui.frame()).toContain("regent fleet · Project alpha");
      expect(tui.row("theirs")).toBeUndefined();

      yield* tui.press("p");
      yield* waitFor(() => tui.row("theirs") !== undefined);
      expect(tui.frame()).toContain("regent fleet · all Projects");
      expect(tui.row("ours")).toBeDefined();
      yield* tui.press("p");
      yield* waitFor(() => tui.row("theirs") === undefined);
      expect(tui.frame()).toContain("regent fleet · Project alpha");

      // `--all` starts with every Project; outside any Project, `p` has nowhere to go.
      const all = yield* renderTui(world, { home: "alpha", all: true });
      yield* waitFor(() => all.row("theirs") !== undefined && all.row("ours") !== undefined);
      const outside = yield* renderTui(world, { home: null });
      yield* waitFor(() => outside.row("theirs") !== undefined);
      yield* outside.press("p");
      yield* waitFor(() => outside.text().includes("not in a Project's directory"));
      expect(outside.row("ours")).toBeDefined();
    }).pipe(Effect.scoped),
  );

  it.effect("fits a narrow pane with a line per Thread, and follows live resizes", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent, pi } = fixture;
      const lead = yield* regent.create("lead");
      yield* regent.delegate({ task: "Look around.", name: "scout" }, lead.id);
      const started = yield* regent.delegate({ task: "Say hi.", name: "greeter" });
      const process = yield* fixture.processOf(pi, started.thread.id);
      yield* waitFor(() => process.prompts.length === 1);
      yield* piTurn(process, "hi");
      const tui = yield* renderTui(fixture, { columns: 40 });
      yield* waitFor(
        () => tui.row("greeter")?.endsWith("!1") === true && tui.frame().includes("Attention: 1"),
      );
      // A one-line header, the tree with a state glyph per Thread, and an Attention footer.
      expect(tui.lines()[0]).toBe("regent · alpha");
      expect(tui.row("lead")).toMatch(/^› ▾ lead [●◐◌■○]$/);
      expect(tui.row("scout")).toMatch(/^ {4}  scout [●◐◌■○]$/);
      expect(tui.row("greeter")).toMatch(/^ {4}greeter [●◐◌■○] !1$/);
      expect(tui.frame()).not.toContain("HARNESS");
      expect(tui.frame()).not.toContain("quit");
      expect(
        tui
          .lines()
          .filter((line) => line.trim() !== "")
          .at(-1),
      ).toBe("Attention: 1 open");
      expect(Math.max(...tui.lines().map((line) => line.length))).toBeLessThanOrEqual(40);

      // Widening the pane brings the full table back; narrowing it again goes back.
      yield* tui.resize(100);
      yield* waitFor(() => tui.frame().includes("HARNESS"));
      expect(tui.lines()[0]).toBe("regent fleet · Project alpha");
      expect(tui.row("lead")).toMatch(/^› ▾ lead\s+general\s+pi\s+headless\s/);
      yield* tui.resize(50);
      yield* waitFor(() => !tui.frame().includes("HARNESS"));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "Attaches the selected Thread on Enter from its own block, and focuses it once open",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const { layout, idleThread, regent } = fixture;
        const { thread } = yield* idleThread;
        const tui = yield* renderTui(fixture, { columns: 40 });
        yield* waitFor(() => tui.row(thread.name) !== undefined);

        yield* tui.press(KEYS.enter);
        yield* waitFor(() => layout.opens.length === 1);
        const { request } = layout.opens[0]!;
        expect(request).toMatchObject({
          thread: { id: thread.id },
          origin: { block: "block:tui" },
          requestedBy: "ben",
          focus: true,
        });
        yield* waitFor(() =>
          tui.text().includes(`Opening ${thread.name} in Rex session alpha-rex`),
        );

        // The Layout runs its command.
        const wrapper = fixture.wrapperFor(request);
        yield* wrapper.ready("block:opened");
        yield* wrapper.started;

        // Enter on a Thread already open focuses its block instead of opening another.
        yield* tui.press(KEYS.enter);
        yield* waitFor(() => layout.focuses.includes("block:opened"));
        yield* waitFor(() => tui.text().includes(`Focused ${thread.name}`));
        expect(layout.opens).toHaveLength(1);
        expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "running" });
      }).pipe(Effect.scoped),
  );

  it.effect("says why an Attach failed: a Layout's error, or the Daemon's refusal", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { layout, idleThread, regent } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture);
      yield* waitFor(() => tui.row(thread.name) !== undefined);

      layout.failWith = "float.sh exited with code 1: no block named block:gone";
      yield* tui.press(KEYS.enter);
      yield* waitFor(() => tui.text().includes("no block named block:gone"));
      expect(tui.text()).toContain(`${thread.name}'s TUI did not open`);

      // A second failure reports its own error, not the first one's.
      yield* eventually(regent.show(thread.id), (detail) => detail.mode === "headless");
      layout.failWith = "float.sh exited with code 2: rex is not running";
      yield* tui.press(KEYS.enter);
      yield* waitFor(() => tui.text().includes("rex is not running"));

      // An archived Thread cannot be Attached; the Daemon's reason reaches the status line.
      yield* regent.archive(thread.id);
      yield* tui.press("a");
      yield* waitFor(() => tui.row(thread.name)?.includes("archived") === true);
      yield* tui.press(KEYS.enter);
      yield* waitFor(() => tui.text().includes(`Couldn't open ${thread.name}: `));
      expect(layout.opens).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("opens Peek through peek_layout, and says why a Peek did not open", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { layout, idleThread, configDir } = fixture;
      const { thread } = yield* idleThread;
      const writeConfig = (toml: string) =>
        NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), toml);
      const tui = yield* renderTui(fixture);
      yield* waitFor(() => tui.row(thread.name) !== undefined);

      // A peek_layout gets the Peek request instead; config.toml is read at each Peek.
      writeConfig(`peek_layout = ["peek-tab", "--narrow"]\n`);
      yield* tui.press("v");
      yield* waitFor(() => layout.peeks.length === 1);
      expect(layout.peeks[0]).toMatchObject({
        request: {
          thread: { id: thread.id },
          project: { name: "alpha", rexSession: "alpha-rex" },
          origin: { block: "block:tui" },
        },
        layout: ["peek-tab", "--narrow"],
      });
      writeConfig(`peek_layout = "layouts/peek.sh"\n`);
      yield* tui.press("v");
      yield* waitFor(() => layout.peeks.length === 2);
      expect(layout.peeks[1]!.layout).toEqual([NodePath.join(configDir, "layouts", "peek.sh")]);

      // A failed Peek, and a config.toml regent cannot read, say why on the status line.
      layout.failWith = "peek.sh exited with code 1: no window";
      yield* tui.press("v");
      yield* waitFor(() =>
        tui.text().includes("Peek failed: peek.sh exited with code 1: no window"),
      );
      writeConfig(`peek_layout = 3\n`);
      yield* tui.press("v");
      yield* waitFor(() => tui.text().includes("config.toml: peek_layout: "));
      expect(layout.peeks).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("outside Rex, says to run regent peek unless a peek_layout places Peek", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { layout, idleThread, configDir } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture, { block: null });
      yield* waitFor(() => tui.row(thread.name) !== undefined);

      yield* tui.press("v");
      yield* waitFor(() => tui.text().includes(`Run regent peek alpha/${thread.name} instead.`));
      expect(layout.peeks).toHaveLength(0);

      NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), `peek_layout = ["peek-tab"]\n`);
      yield* tui.press("v");
      yield* waitFor(() => layout.peeks.length === 1);
      expect(layout.peeks[0]).toMatchObject({ request: { origin: null }, layout: ["peek-tab"] });
    }).pipe(Effect.scoped),
  );

  it.effect("offers no key that stops, archives, sends, approves, or answers", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { layout, idleThread, regent } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture);
      yield* waitFor(() => tui.row(thread.name) !== undefined);
      expect(tui.frame()).toContain("⏎ open  v peek");
      for (const key of ["s", "x", "d", "y", "n", "m", "r", "\u007F", "\t"]) yield* tui.press(key);
      yield* tui.press("a");
      yield* waitFor(() => tui.frame().includes("archived shown"));
      const after = yield* regent.show(thread.id);
      expect(after).toMatchObject({ archivedAt: null, mode: "headless" });
      expect(layout.opens).toHaveLength(0);
      expect(layout.peeks).toHaveLength(0);
    }).pipe(Effect.scoped),
  );
});
