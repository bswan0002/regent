/**
 * `regent tui` (#54, #161), rendered with Ink's test renderer against a real in-process daemon's
 * `fleet` stream, with keys typed into it, attaches dispatched over the socket, and layout opens,
 * focuses, and peeks recorded by the fake Rex executor.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Leaves an untracked file in a real worktree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { AttachCancel, ThreadAttach } from "../src/attach/operations.ts";
import { ConnectionLost } from "../src/client/Connection.ts";
import type { Speaker } from "../src/client/Verbs.ts";
import type { DaemonClient } from "../src/client/DaemonClient.ts";
import { makeChatSource, type ChatSource } from "../src/tui/chatSource.ts";
import { connect } from "./harness.ts";
import { App, type FleetFeed, type FeedListener } from "../src/tui/App.ts";
import { tuiDaemonCalls } from "../src/tui/daemonCalls.ts";
import { connectionFeed } from "../src/tui/feed.ts";
import type { InboxSource } from "../src/tui/inboxSource.ts";
import { cells } from "../src/tui/line.ts";
import { MOUSE_OFF, MOUSE_ON } from "../src/tui/mouse.ts";
import { peekFromTui } from "../src/tui/peek.ts";
import { setupAttach } from "./attachFixture.ts";
import type { FakeLayout } from "./fakeLayout.ts";
import { layoutNamesIn } from "../src/attach/Layout.ts";
import { field, piTurn, setupCreate, single, createdThread } from "./createFixture.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { socketProxy } from "./socketProxy.ts";
import { makeWorld } from "./world.ts";

const KEYS = { down: "\u001B[B", up: "\u001B[A", left: "\u001B[D", right: "\u001B[C", enter: "\r" };
const OPENED_AT_CLOCK = Date.parse("2026-01-01T00:00:00Z");
const PI_PROJECT = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n`;

/** A Thread's row: the selection bar, tree guides, state glyph, then its name. */
const ROW_NAME = /^[▌ ] (?:[├└│] | {2})*[●◐○◌■✓] (\S+)/;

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
  /** The world's connection, as the user. */
  readonly client: DaemonClient;
  readonly layout: FakeLayout;
  /** Where `config.toml`, and so `peek_layout`, is read from. */
  readonly configDir: string;
}

interface TuiOptions {
  readonly now?: () => number;
  readonly chat?: ChatSource;
  readonly wrapInbox?: (inbox: InboxSource) => InboxSource;
  readonly wrapFeed?: (feed: FleetFeed) => FleetFeed;
  /** The TUI's own project (`--project`, or the cwd's); null outside any. */
  readonly home?: string | null;
  /** `--all`. */
  readonly all?: boolean;
  /** The terminal's width. */
  readonly columns?: number;
  /** The terminal's height: 30 unless set. */
  readonly rows?: number;
  /** The TUI's own Rex block; null outside Rex. */
  readonly block?: string | null;
  /** Holds the attach's reply back from the TUI until it resolves. */
  readonly attachReply?: Promise<void>;
  /** `App`'s `openingGraceMs`. */
  readonly openingGraceMs?: number;
  /** `App`'s `seenAfterMs`. */
  readonly seenAfterMs?: number;
  /** Who runs the TUI: the user unless set. */
  readonly speaker?: Speaker;
}

/**
 * `regent tui` on the world's daemon, in Rex block `block:tui` unless `block` says otherwise,
 * unmounted when the scope closes.
 */
const renderTui = (world: TuiWorld, options: TuiOptions = {}) =>
  Effect.gen(function* () {
    const rex = world.layout;
    const block = options.block === undefined ? "block:tui" : (options.block ?? undefined);
    /**
     * The Threads the TUI sent `thread.attach` for, in order, recorded as it sends each: a key
     * that sends nothing shows here at once, while a drain cannot see a call still on its way.
     */
    const attaches: Array<string | undefined> = [];
    // The world's Daemon stays up, so the feed never reconnects.
    const feed = yield* connectionFeed({
      subscribe: world.client.subscribe,
      reconnect: Effect.void,
    });
    const client: DaemonClient = {
      ...world.client,
      dispatch: (operation, payload, dispatchOptions) => {
        const sent = world.client.dispatch(operation, payload, dispatchOptions);
        if (operation.name !== ThreadAttach.name) return sent;
        attaches.push(dispatchOptions?.threadId);
        const reply = options.attachReply;
        return reply === undefined
          ? sent
          : sent.pipe(Effect.tap(() => Effect.promise(() => reply)));
      },
    };
    const calls = tuiDaemonCalls({
      current: () => client,
      origin: block,
      ...(options.speaker ? { speaker: options.speaker } : {}),
    });
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        render(
          createElement(App, {
            feed: options.wrapFeed?.(feed) ?? feed,
            ...calls,
            inbox: options.wrapInbox?.(calls.inbox) ?? calls.inbox,
            ...(options.chat ? { chat: options.chat } : {}),
            layouts: () => layoutNamesIn(world.configDir),
            peek: peekFromTui({
              rex: rex.layout,
              origin: block,
              regent: ["node", "regent.ts"],
              configDir: world.configDir,
            }),
            home: options.home === undefined ? "alpha" : options.home,
            all: options.all ?? false,
            now: options.now ?? (() => OPENED_AT_CLOCK),
            refreshMs: 0,
            ...(options.openingGraceMs === undefined
              ? {}
              : { openingGraceMs: options.openingGraceMs }),
            ...(options.seenAfterMs === undefined ? {} : { seenAfterMs: options.seenAfterMs }),
          }),
        ),
      ),
      (app) => Effect.sync(() => app.unmount()),
    );
    // Ink flushes a confirmation by writing an empty chunk and awaiting its
    // callback. ink-testing-library records that as a frame and drops the callback.
    const write = app.stdout.write;
    let flushes = 0;
    app.stdout.write = (chunk, flushed?: () => void) => {
      if (chunk) write(chunk);
      else if (flushed) flushes++;
      flushed?.();
    };
    const resize = (columns: number, rows = options.rows ?? 30) =>
      Effect.sync(() => {
        Object.defineProperty(app.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(app.stdout, "rows", { value: rows, configurable: true });
        app.stdout.emit("resize");
      });
    yield* resize(options.columns ?? 100);
    /** Every write to stdout, Ink's frames and the escapes written beside them. */
    const written = () => app.stdout.frames as ReadonlyArray<string>;
    /** A Program Status report or a mouse mode, written beside Ink's frames, not as one. */
    const besideFrames = (write: string) =>
      PROGRAM_STATUS.test(write) || write === MOUSE_ON || write === MOUSE_OFF;
    const frame = () => plain(written().findLast((write) => !besideFrames(write)));
    const statuses = () =>
      written()
        .filter((write) => PROGRAM_STATUS.test(write))
        .map(readProgramStatus);
    const lines = () => frame().split("\n");
    /** The footer: the frame's line with `? help` at its right edge. */
    const footer = () => lines().findLast((line) => line.endsWith("? help")) ?? "";
    /** The frame's words, as wrapped lines read on. */
    const text = () => lines().join(" ");
    /** Whether Chat's composer is empty and answers nothing: a prompt on its own. */
    const prompting = () => lines().some((line) => line.trim() === "›");
    /** The frame's line for a Thread, by name. */
    const row = (name: string) => lines().find((line) => ROW_NAME.exec(line)?.[1] === name);
    const press = (key: string) => Effect.sync(() => app.stdin.write(key));
    /** The 1-based screen row of the frame's first line that matches: the frame fills the screen. */
    const screenRow = (matches: (line: string) => boolean) => {
      const index = lines().findIndex(matches);
      if (index === -1) throw new Error(`No line matches in:\n${frame()}`);
      return index + 1;
    };
    /** The screen row a Thread's line is on. */
    const rowOf = (name: string) => {
      const line = row(name);
      return screenRow((candidate) => candidate === line);
    };
    /** A left press and release at a screen cell, as the terminal reports it in SGR. */
    const click = (screenRow: number, column = 3) =>
      press(`\u001B[<0;${column};${screenRow}M\u001B[<0;${column};${screenRow}m`);
    /**
     * Waits for Ink to render what `check` looks for. The fleet reaches the TUI over the socket
     * and Ink renders on its own schedule, so no daemon signal marks it.
     */
    const renders = (what: string, check: () => boolean) =>
      waitOutsideDaemon(`the TUI renders ${what}`, check).pipe(
        // The frame it timed out on, to see what rendered instead.
        Effect.tapDefect(() => Effect.logError(frame())),
      );
    const reported = (count: number) =>
      waitOutsideDaemon(
        `the TUI has written ${count} Program Status reports`,
        () => statuses().length === count,
      );
    /** The TUI calls the layout for a peek itself, not through the daemon. */
    const peeked = (count: number) =>
      waitOutsideDaemon(
        `the TUI has asked the layout for ${count} peeks`,
        () => rex.peeks.length === count,
      );
    return {
      app,
      rex,
      attaches,
      written,
      flushes: () => flushes,
      frame,
      lines,
      footer,
      text,
      prompting,
      row,
      press,
      resize,
      statuses,
      screenRow,
      rowOf,
      click,
      renders,
      reported,
      peeked,
    };
  });

/**
 * The layout's pane closes while its `regent attach --here` waits for the handoff, so the wrapper
 * calls the attach off before any TUI starts (`waitInPane`).
 */
const paneClosesInHandoff = (
  dispatch: Effect.Success<ReturnType<typeof makeWorld>>["dispatch"],
  threadId: string,
) =>
  Effect.gen(function* () {
    const { attachId } = yield* dispatch(ThreadAttach, { here: true }, threadId);
    yield* dispatch(AttachCancel, { attachId: attachId! }, threadId);
  });

describe("regent tui", () => {
  it.effect("shows a live tree that follows a create, its Reply, and an archive", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        regent,
        world: {
          verbs,
          pi,
          drain,
          regent: { archive },
        },
      } = fixture;
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const leadProcess = yield* fixture.world.wake(pi, lead.id);
      const link = yield* fixture.world.linkOf(leadProcess);
      const tui = yield* renderTui(fixture.world, { home: null });
      yield* tui.renders("lead's row", () => tui.row("lead") !== undefined);
      expect(tui.lines()[0]).toMatch(/^ Regent · all projects {3}Fleet {2}Inbox\b/);
      expect(tui.frame()).toContain(" ▾ alpha  1");
      expect(tui.footer()).not.toMatch(/i inbox \d+/);

      yield* link.create({ task: "Count the files.\nThen report." });
      yield* piTurn(leadProcess, "Created.");
      yield* drain();
      const child = yield* regent.show("general-1");
      const childProcess = yield* fixture.world.processOf(pi, child.id);
      expect(childProcess.prompts).toHaveLength(1);
      yield* tui.renders(
        "the child's task under a waiting lead",
        () =>
          tui.row("general-1")?.includes("Count the files.") === true &&
          tui.row("lead")?.includes("◐") === true,
      );
      const lines = tui.lines();
      const leadLine = lines.indexOf(tui.row("lead")!);
      // The child sits under its parent's guide, with its Request, harness, and the Request's age.
      expect(lines[leadLine]).toMatch(/^▌ ◐ lead\s+pi\s*$/);
      expect(lines[leadLine + 1]).toMatch(
        /^ {2}└ [●◐○◌■] general-1 {2}Count the files\.\s+pi\s+\d+[smhd]$/,
      );

      yield* piTurn(childProcess, "There are 42.");
      yield* tui.renders(
        "lead no longer waiting and the child's task done",
        () =>
          tui.row("lead")?.includes("◐") === false &&
          tui.row("general-1")?.includes("Count the files.") === false,
      );

      yield* archive(child.id);
      yield* tui.renders("the archived child gone", () => tui.row("general-1") === undefined);
      expect(tui.row("lead")).toMatch(/^▌ [●◐○◌■] lead\s/);
    }).pipe(Effect.scoped),
  );

  it.effect("moves, collapses, toggles archived, and opens peek on v", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        world: {
          verbs,
          regent: { archive },
        },
      } = fixture;
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const started = single(
        yield* verbs.human.create({
          where: { project: "alpha" },
          task: "Look around.",
          name: "scout",
          parent: { ref: lead.id },
        }),
      );
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("scout's row", () => tui.row("scout") !== undefined);

      // Down selects the child; `v` opens peek on it, floating over the TUI's tab.
      yield* tui.press(KEYS.down);
      yield* tui.renders("scout selected", () => tui.row("scout")?.startsWith("▌") === true);
      yield* tui.press("v");
      yield* tui.peeked(1);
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
      yield* tui.renders("the peek's status", () => tui.frame().includes("Peek on scout opened."));

      // Left on a child selects its parent; left again collapses the parent's subtree.
      yield* tui.press(KEYS.left);
      yield* tui.renders("lead selected", () => tui.row("lead")?.startsWith("▌") === true);
      yield* tui.press(KEYS.left);
      yield* tui.renders("lead collapsed", () => tui.row("scout") === undefined);
      expect(tui.row("lead")).toMatch(/^▌ [●◐○◌■] lead \+1\b/);
      yield* tui.press(KEYS.right);
      yield* tui.renders("lead expanded", () => tui.row("scout") !== undefined);

      // Archived Threads are hidden until `a` shows them.
      yield* archive(started.thread.id);
      yield* tui.renders("the archived scout gone", () => tui.row("scout") === undefined);
      yield* tui.press("a");
      yield* tui.renders("scout's archived row", () => tui.row("scout") !== undefined);
      expect(tui.frame()).toContain("+archived");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "folds settled children into a line that expands, and u or a Message brings one back",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate();
        const {
          world: { verbs, pi, drain },
        } = fixture;
        const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
          .thread;
        const ids = new Map<string, string>();
        for (const name of ["kid-1", "busy", "kid-2", "kid-3"]) {
          const started = single(
            yield* verbs.human.create({
              where: { project: "alpha" },
              task: `Task ${name}.`,
              name,
              parent: { ref: lead.id },
            }),
          );
          ids.set(name, started.thread.id);
        }
        yield* drain();
        for (const name of ["kid-1", "kid-2", "kid-3"]) {
          yield* piTurn(yield* fixture.world.processOf(pi, ids.get(name)!), "Done.");
          yield* drain();
          yield* verbs.human.settle({ thread: { ref: ids.get(name)! } });
        }
        const tui = yield* renderTui(fixture.world);
        const foldLine = () => tui.lines().find((line) => /\d+ settled/.test(line));
        yield* tui.renders("the folded line", () => foldLine()?.includes("3 settled") === true);
        expect(tui.row("busy")).toBeDefined();
        for (const name of ["kid-1", "kid-2", "kid-3"]) expect(tui.row(name)).toBeUndefined();
        // The footer offers settle on a Thread in play.
        expect(tui.footer()).toContain("s settle");
        expect(tui.footer()).not.toContain("u unsettle");
        // The live child, then the fold, both under lead.
        const lines = tui.lines();
        const leadLine = lines.indexOf(tui.row("lead")!);
        expect(lines[leadLine + 1]).toMatch(/^ {2}├ [●◐○◌■] busy\s/);
        expect(lines[leadLine + 2]).toMatch(/^ {2}└ ▸ 3 settled$/);

        // The line is selectable, and space expands it.
        yield* tui.press(KEYS.down);
        yield* tui.renders("busy selected", () => tui.row("busy")?.startsWith("▌") === true);
        yield* tui.press(KEYS.down);
        yield* tui.renders("the fold selected", () => foldLine()?.startsWith("▌") === true);
        expect(tui.footer()).toMatch(/^ ⏎ show settled {2}←→ fold /);
        yield* tui.press(" ");
        yield* tui.renders("the settled children", () => tui.row("kid-1") !== undefined);
        expect(foldLine()).toMatch(/^▌ └ ▾ 3 settled\s*$/);
        expect(tui.row("kid-2")).toMatch(/^ {4}├ ✓ kid-2\s/);

        // u on a settled child puts it back in the tree.
        yield* tui.press(KEYS.down);
        yield* tui.renders("kid-1 selected", () => tui.row("kid-1")?.startsWith("▌") === true);
        // And unsettle, not settle, on a settled one.
        expect(tui.footer()).toContain("u unsettle");
        expect(tui.footer()).not.toContain("s settle");
        yield* tui.press("u");
        yield* tui.renders("kid-1 back in play", () => foldLine()?.includes("2 settled") === true);
        expect(tui.row("kid-1")).toMatch(/^▌ ├ [●◐○◌■] kid-1\s/);
        expect(tui.frame()).toContain("Unsettled kid-1.");
        expect((yield* fixture.regent.show("kid-1")).settledAt).toBeNull();

        // A Message that wakes a settled child unsettles it too.
        yield* verbs.human.send({ to: { ref: ids.get("kid-2")! }, body: "One more thing." });
        yield* drain();
        yield* tui.renders("kid-2 back in play", () => foldLine()?.includes("1 settled") === true);
        expect(tui.row("kid-2")).not.toContain("✓");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "s settles the selected Thread and moves on to the next one in play, wrapping, unless it is busy",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate();
        const {
          world: { verbs, drain },
        } = fixture;
        single(
          yield* verbs.human.create({
            where: { project: "alpha" },
            task: "Look.",
            name: "scout",
          }),
        );
        for (const name of ["a", "b", "c"]) {
          yield* verbs.human.create({ where: { project: "alpha" }, name });
        }
        yield* drain();
        const tui = yield* renderTui(fixture.world);
        yield* tui.renders("c's row", () => tui.row("c") !== undefined);
        const selected = (name: string) => tui.row(name)?.startsWith("▌") === true;

        yield* tui.press(KEYS.down);
        yield* tui.renders("a selected", () => selected("a"));
        yield* tui.press("s");
        yield* tui.renders(
          "b selected and a folded away",
          () => selected("b") && tui.row("a") === undefined,
        );
        expect(tui.frame()).toContain("Settled a.");
        expect(tui.frame()).toContain("▸ settled · 1");
        expect((yield* fixture.regent.show("a")).settledAt).not.toBeNull();

        // From the last live row, the selection wraps to the first.
        yield* tui.press(KEYS.down);
        yield* tui.renders("c selected", () => selected("c"));
        yield* tui.press("s");
        yield* tui.renders(
          "scout selected and c folded away",
          () => selected("scout") && tui.row("c") === undefined,
        );
        expect(tui.frame()).toContain("▸ settled · 2");

        // scout serves an open Request, so it stays, and so does the selection.
        yield* tui.press("s");
        yield* tui.renders("why scout was left in play", () =>
          /Left scout in play: .*alpha:scout has 1 open Request to answer\./.test(tui.text()),
        );
        expect(selected("scout")).toBe(true);
        expect((yield* fixture.regent.show("scout")).settledAt).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps an archived Thread whose workspace was kept in sight, with its attention marker",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate({ git: true });
        const {
          regent,
          world: {
            verbs,
            regent: { archive },
          },
        } = fixture;
        const started = single(
          yield* verbs.human.create({
            where: { project: "alpha" },
            task: "Work in your own checkout.",
            isolation: "isolated",
            name: "impl",
          }),
        );
        const settled = yield* regent.settled(started.thread.id);
        const tui = yield* renderTui(fixture.world);
        yield* tui.renders("impl's row", () => tui.row("impl") !== undefined);

        NodeFS.writeFileSync(NodePath.join(settled.path, "scratch.txt"), "unsaved\n");
        yield* archive(started.thread.id);
        // Archived Threads are hidden, but this one waits on the user, so its row stays.
        // Two items: the kept workspace, and the user's failed Request (archiving fails it).
        yield* tui.renders("impl's two items", () => / impl !2\b/.test(tui.row("impl") ?? ""));
        expect(tui.footer()).toContain("i inbox 2");
        expect(tui.frame()).not.toContain("+archived");

        // The workspace goes, and the failed Request still waits on the user.
        yield* regent.removeWorkspace(started.thread.id, true);
        yield* tui.renders("impl's one item left", () => / impl !1\b/.test(tui.row("impl") ?? ""));
      }).pipe(Effect.scoped),
  );

  it.effect("drops an archived Thread from the tree once its kept workspace is removed", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const {
        regent,
        world: {
          verbs,
          pi,
          drain,
          regent: { archive },
        },
      } = fixture;
      const started = single(
        yield* verbs.human.create({
          where: { project: "alpha" },
          task: "Work in your own checkout.",
          isolation: "isolated",
          name: "impl",
        }),
      );
      const settled = yield* regent.settled(started.thread.id);
      yield* drain();
      yield* piTurn(yield* fixture.world.processOf(pi, started.thread.id), "Done.");
      yield* drain();
      // Reading the Reply resolves its item, so only the kept workspace will hold impl in sight.
      const { messages } = yield* fixture.world.query("human.inbox", {});
      yield* fixture.world.dispatch("human.inbox.read", { messageIds: messages.map((m) => m.id) });
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("impl's row", () => tui.row("impl") !== undefined);

      NodeFS.writeFileSync(NodePath.join(settled.path, "scratch.txt"), "unsaved\n");
      yield* archive(started.thread.id);
      yield* tui.renders("impl's kept workspace item", () =>
        / impl !1\b/.test(tui.row("impl") ?? ""),
      );
      // A narrow pane shows it too.
      yield* tui.resize(40);
      yield* tui.renders("the narrow pane", () => tui.lines()[1] === "─".repeat(40));
      expect(tui.row("impl")).toMatch(/^▌ [●◐○◌■] impl !1•\s*$/);

      yield* regent.removeWorkspace(started.thread.id, true);
      yield* tui.renders("impl gone from the tree", () => tui.row("impl") === undefined);
    }).pipe(Effect.scoped),
  );

  it.effect("counts the open attention items in the footer and marks their Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        world: { verbs, pi, drain },
      } = fixture;
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("an empty fleet", () => tui.frame().includes("No Threads in alpha yet."));
      const started = single(
        yield* verbs.human.create({ where: { project: "alpha" }, task: "Say hi." }),
      );
      yield* drain();
      const childProcess = yield* fixture.world.processOf(pi, started.thread.id);
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "hi");
      // Its Reply to the user opens a message-to-human item.
      // The footer and the Thread's mark can land in separate frames, so wait for both.
      yield* tui.renders(
        "the open item in the footer and on the Thread",
        () =>
          tui.footer().includes("i inbox 1") && / general-1 !1\b/.test(tui.row("general-1") ?? ""),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports Rex Program Status blocked while attention items are open in its scope, and clears it",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT, beta: PI_PROJECT } });
        const create = (project: string, name: string) =>
          world.dispatch("thread.create", { project, name }).pipe(Effect.map(createdThread));
        const linkTo = (threadId: string) =>
          Effect.flatMap(world.wake(world.pi, threadId), (process) => world.linkOf(process));
        const ours = yield* linkTo((yield* create("alpha", "ours")).id);
        const theirs = yield* linkTo((yield* create("beta", "theirs")).id);
        const readInboxFrom = (from: string) =>
          Effect.gen(function* () {
            const { messages } = yield* world.query("human.inbox", {});
            const read = messages.filter((message) => message.from === from).slice(0, 1);
            yield* world.dispatch("human.inbox.read", { messageIds: read.map((m) => m.id) });
          });

        // An item in another project is outside the TUI's scope, so it reports nothing.
        yield* theirs.send({ to: "human", body: "Not yours." });
        yield* world.drain();
        expect(yield* world.regent.attention()).toHaveLength(1);
        const tui = yield* renderTui(world, { home: "alpha" });
        yield* tui.renders(
          "no open items in scope",
          () => tui.footer() !== "" && !/i inbox \d+/.test(tui.footer()),
        );
        expect(tui.statuses()).toEqual([]);

        yield* ours.send({ to: "human", body: "A question." });
        yield* tui.reported(1);
        expect(tui.written()).toContain(
          `\u001B]7501;state=blocked:kind=question:app=regent:msg=${Buffer.from("1 needs you").toString("base64")}\u001B\\`,
        );
        yield* ours.send({ to: "human", body: "Another." });
        yield* tui.reported(2);
        expect(tui.statuses()).toEqual([
          "blocked question regent: 1 needs you",
          "blocked question regent: 2 need you",
        ]);

        // Every project's items count once every project is shown; reloading the fleet to show
        // archived Threads reports nothing new.
        yield* tui.press("p");
        yield* tui.reported(3);
        yield* tui.press("p");
        yield* tui.reported(4);
        const beforeReload = tui.written().length;
        yield* tui.press("a");
        yield* tui.renders("the fleet reconnecting", () =>
          tui
            .written()
            .slice(beforeReload)
            .some((write) => plain(write).includes("Connecting to the Daemon…")),
        );
        yield* tui.renders("the reloaded fleet's items", () => tui.footer().includes("i inbox 2"));
        expect(tui.statuses().slice(2)).toEqual([
          "blocked question regent: 3 need you",
          "blocked question regent: 2 need you",
        ]);

        // Reading the Messages resolves their items; the last one clears the status.
        yield* readInboxFrom("alpha:ours");
        yield* tui.reported(5);
        yield* readInboxFrom("alpha:ours");
        yield* tui.reported(6);
        expect(tui.statuses().slice(4)).toEqual(["blocked question regent: 1 needs you", "clear"]);

        // Quitting clears an open status, as does an unmount, Ink's exit on a signal.
        yield* ours.send({ to: "human", body: "One more." });
        yield* tui.reported(7);
        yield* tui.press("q");
        yield* tui.reported(8);
        expect(tui.statuses().at(-1)).toBe("clear");
        const other = yield* renderTui(world, { home: "alpha" });
        yield* other.reported(1);
        other.app.unmount();
        expect(other.statuses()).toEqual(["blocked question regent: 1 needs you", "clear"]);
      }).pipe(Effect.scoped),
  );

  it.effect("shows a Message a Thread sent you in the Inbox, and x marks it read", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
      const ours = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
      );
      const link = yield* world.linkOf(yield* world.wake(world.pi, ours.id));
      yield* link.send({ to: "human", body: "The build is green.\nMerge when ready." });
      yield* world.drain();
      const tui = yield* renderTui(world, { home: "alpha" });
      yield* tui.renders("the open item's hint", () => tui.footer().includes("i inbox 1"));

      yield* tui.press("i");
      yield* tui.renders("the Message's body", () =>
        tui.text().includes("The build is green. Merge when ready."),
      );
      // The Inbox counts the one open item, the Message's, once.
      expect(yield* world.regent.attention()).toHaveLength(1);
      expect(tui.lines()[0]).toMatch(/^ Regent · alpha {3}Fleet {2}Inbox 1 · 1 new {3,}1 Message$/);
      expect(tui.lines().filter((line) => / »• ours /.test(line))).toHaveLength(1);

      yield* tui.press("x");
      yield* tui.renders("the outcome", () =>
        tui.text().includes("Marked the Message from ours read."),
      );
      yield* world.drain();
      const { messages } = yield* world.query("human.inbox", { all: true });
      expect(messages.map((message) => [message.body, message.readAt !== null])).toEqual([
        ["The build is green.\nMerge when ready.", true],
      ]);
      expect(yield* world.regent.attention()).toEqual([]);
      yield* tui.renders("the empty Inbox", () => tui.text().includes("Nothing needs you."));
      expect(tui.lines()[0]).toBe(" Regent · alpha   Fleet  Inbox");
    }).pipe(Effect.scoped),
  );

  it.effect("allows an approval on y, for the session on Y, and denies it with a reason on d", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        projects: { alpha: `[defaults]\nharness = "claude"\nmodel = "model-a"\n` },
      });
      const ours = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
      );
      const process = yield* world.wake(world.claude, ours.id, "Write the files.");
      /** The Thread asks to write `file`; resolves once its approval is open. */
      const ask = (requestId: string, file: string) =>
        Effect.gen(function* () {
          yield* process.requestApproval({
            requestId,
            tool: "Write",
            input: { file_path: file, content: "hi" },
            title: `Claude wants to write ${file}`,
          });
          yield* process.handled;
          yield* world.drain();
        });
      yield* ask("toolu_1", "/tmp/one.txt");
      const tui = yield* renderTui(world, { home: "alpha", columns: 80 });
      yield* tui.renders("the open item's hint", () => tui.footer().includes("i inbox 1"));
      yield* tui.press("i");
      yield* tui.renders("the approval's keys", () =>
        /^ y allow {2}Y session {2}d deny {2}o open {2}i fleet/.test(tui.footer()),
      );
      yield* tui.renders("its call", () => tui.text().includes("Write: /tmp/one.txt"));

      yield* tui.press("Y");
      yield* tui.renders("the outcome", () =>
        tui.text().includes("Allowed ours to run Write: /tmp/one.txt, and again this session."),
      );
      yield* world.drain();
      yield* tui.renders("the empty Inbox", () => tui.text().includes("Nothing needs you."));

      yield* ask("toolu_2", "/tmp/two.txt");
      yield* tui.renders("the second approval", () => tui.text().includes("Write: /tmp/two.txt"));
      // Esc in the composer denies nothing.
      yield* tui.press("d");
      yield* tui.renders("the composer", () => tui.text().includes("deny ours because ›"));
      expect(tui.footer()).toMatch(/^ ⏎ send {2}Esc cancel +\? help$/);
      yield* tui.press("Not yet.");
      yield* tui.renders("the reason typed", () => tui.text().includes("› Not yet."));
      yield* tui.press("\u001B");
      yield* tui.renders("the composer closed", () => !tui.text().includes("deny ours because"));
      expect(yield* world.drain()).toBe(0);
      expect(process.answers).toHaveLength(1);

      yield* tui.press("d");
      yield* tui.renders("the composer", () => tui.text().includes("deny ours because ›"));
      yield* tui.press("Not that file.");
      yield* tui.renders("the reason typed", () => tui.text().includes("› Not that file."));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the outcome", () =>
        tui.text().includes("Denied ours's call: Write: /tmp/two.txt."),
      );
      yield* world.drain();

      yield* ask("toolu_3", "/tmp/three.txt");
      yield* tui.renders("the third approval", () => tui.text().includes("Write: /tmp/three.txt"));
      yield* tui.press("y");
      yield* tui.renders("the outcome", () =>
        tui.text().includes("Allowed ours to run Write: /tmp/three.txt."),
      );
      yield* world.drain();
      expect(process.answers).toEqual([
        { requestId: "toolu_1", answer: { decision: "allow", scope: "session" } },
        { requestId: "toolu_2", answer: { decision: "deny", reason: "Not that file." } },
        { requestId: "toolu_3", answer: { decision: "allow", scope: "once" } },
      ]);
      expect(yield* world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("answers a question on r, from the composer", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
      const ours = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
      );
      const process = yield* world.wake(world.pi, ours.id);
      const link = yield* world.linkOf(process);
      yield* process.startTurn;
      yield* link.ask({ question: "Ship it?" });
      yield* process.endTurn("completed", "I asked.");
      yield* process.handled;
      yield* world.drain();
      const [question] = yield* world.regent.attention();
      expect(question).toMatchObject({ kind: "question-unanswered", resolvedAt: null });
      const tui = yield* renderTui(world, { home: "alpha", columns: 80 });
      yield* tui.renders("the open item's hint", () => tui.footer().includes("i inbox 1"));
      yield* tui.press("i");
      yield* tui.renders("the question's keys", () =>
        /^ r answer {2}o open Thread/.test(tui.footer()),
      );
      expect(tui.text()).toContain("Ship it?");
      const prompts = process.prompts.length;

      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.text().includes("answer ours ›"));
      yield* tui.press("Yes, ship it.");
      yield* tui.renders("the answer typed", () => tui.text().includes("› Yes, ship it."));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the outcome", () => tui.text().includes("Answered ours's question."));
      yield* world.drain();
      expect(process.prompts).toHaveLength(prompts + 1);
      expect(process.prompts.at(-1)).toMatch(/The answer follows\.\]\n\nYes, ship it\.$/);
      const [answered] = yield* world.regent.attention(true);
      expect(answered).toMatchObject({ resolution: "The question was answered." });
    }).pipe(Effect.scoped),
  );

  it.effect("replies to a Message on r and marks it read; Esc in the composer sends nothing", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
      const ours = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
      );
      const process = yield* world.wake(world.pi, ours.id);
      const link = yield* world.linkOf(process);
      yield* process.startTurn;
      yield* link.send({ to: "human", body: "The build is green." });
      yield* process.endTurn("completed");
      yield* process.handled;
      yield* world.drain();
      const tui = yield* renderTui(world, { home: "alpha", columns: 80 });
      yield* tui.renders("the open item's hint", () => tui.footer().includes("i inbox 1"));
      yield* tui.press("i");
      yield* tui.renders("the Message's keys", () =>
        /^ r reply {2}x mark read {2}o open Thread/.test(tui.footer()),
      );
      expect(tui.text()).toContain("The build is green.");
      const prompts = process.prompts.length;

      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.text().includes("reply to ours ›"));
      yield* tui.press("Never mind.");
      yield* tui.renders("the reply typed", () => tui.text().includes("› Never mind."));
      yield* tui.press("\u001B");
      yield* tui.renders("the composer closed", () => !tui.text().includes("reply to ours"));
      expect(yield* world.drain()).toBe(0);
      expect(process.prompts).toHaveLength(prompts);
      const unread = yield* world.query("human.inbox", {});
      expect(unread.messages.map((message) => message.body)).toEqual(["The build is green."]);

      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.text().includes("reply to ours ›"));
      yield* tui.press("Merged.");
      yield* tui.renders("the reply typed", () => tui.text().includes("› Merged."));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the outcome", () => tui.text().includes("Sent your reply to ours"));
      yield* world.drain();
      expect(process.prompts).toHaveLength(prompts + 1);
      expect(process.prompts.at(-1)).toMatch(/Merged\.$/);
      const { messages } = yield* world.query("human.inbox", { all: true });
      expect(messages.map((message) => [message.body, message.readAt !== null])).toEqual([
        ["The build is green.", true],
      ]);
      expect(yield* world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("resets a spent Wake budget on b, and messages the Thread on r", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        projects: { alpha: PI_PROJECT },
        config: "wake_budget = 1\n",
      });
      const a = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "a" }),
      );
      const b = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "b" }),
      );
      const processA = yield* world.wake(world.pi, a.id);
      const processB = yield* world.wake(world.pi, b.id);
      const finishTurn = Effect.gen(function* () {
        yield* processB.startTurn;
        yield* processB.endTurn("completed");
        yield* processB.handled;
        yield* world.drain();
      });
      yield* finishTurn;
      const linkA = yield* world.linkOf(processA);
      /** a's Messages to b until b's budget is spent and one is held: the first wakes b. */
      const spend = (first: string, second: string) =>
        Effect.gen(function* () {
          yield* linkA.send({ to: "b", body: first });
          yield* world.drain();
          yield* finishTurn;
          yield* linkA.send({ to: "b", body: second });
          yield* world.drain();
          expect(yield* world.regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 0, heldCount: 1 });
        });
      yield* spend("one", "two");
      const tui = yield* renderTui(world, { home: "alpha", columns: 80 });
      yield* tui.renders("the open item's hint", () => tui.footer().includes("i inbox 1"));
      yield* tui.press("i");
      yield* tui.renders("the spent budget's keys", () =>
        /^ r message {2}b reset {2}v peek {2}o open/.test(tui.footer()),
      );

      yield* tui.press("b");
      yield* tui.renders("the outcome", () =>
        tui.text().includes("Reset b's Wake budget to 1; 1 held Message released."),
      );
      yield* world.drain();
      expect(yield* world.regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
      expect(processB.prompts.at(-1)).toMatch(/two$/);
      expect(yield* world.regent.attention()).toEqual([]);
      yield* tui.renders("the empty Inbox", () => tui.text().includes("Nothing needs you."));
      yield* finishTurn;

      // r messages the Thread instead, which a Message from you wakes, resetting its budget too.
      yield* spend("three", "four");
      yield* tui.renders("the spent budget's keys", () =>
        /^ r message {2}b reset {2}v peek {2}o open/.test(tui.footer()),
      );
      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.text().includes("message b ›"));
      yield* tui.press("Stop looping.");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the outcome", () => tui.text().includes("Sent your Message to b"));
      yield* world.drain();
      expect(processB.prompts.at(-1)).toMatch(/Stop looping\.$/);
      expect(yield* world.regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 1 });
      expect(yield* world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows its own project, and p switches between it and every project", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT, beta: PI_PROJECT } });
      const create = (project: string, name: string) =>
        world.dispatch("thread.create", { project, name });
      yield* create("alpha", "ours");
      yield* create("beta", "theirs");
      const tui = yield* renderTui(world, { home: "alpha" });
      yield* tui.renders("ours's row", () => tui.row("ours") !== undefined);
      expect(tui.lines()[0]).toMatch(/^ Regent · alpha {3}Fleet {2}Inbox\b/);
      expect(tui.row("theirs")).toBeUndefined();

      yield* tui.press("p");
      yield* tui.renders("every project", () => tui.row("theirs") !== undefined);
      expect(tui.lines()[0]).toMatch(/^ Regent · all projects {3}Fleet {2}Inbox\b/);
      expect(tui.row("ours")).toBeDefined();
      yield* tui.press("p");
      yield* tui.renders("its own project again", () => tui.row("theirs") === undefined);
      expect(tui.lines()[0]).toMatch(/^ Regent · alpha {3}Fleet {2}Inbox\b/);

      // `--all` starts with every project; outside any project, `p` has nowhere to go.
      const all = yield* renderTui(world, { home: "alpha", all: true });
      yield* all.renders(
        "both projects' rows",
        () => all.row("theirs") !== undefined && all.row("ours") !== undefined,
      );
      const outside = yield* renderTui(world, { home: null });
      yield* outside.renders("theirs's row", () => outside.row("theirs") !== undefined);
      yield* outside.press("p");
      yield* outside.renders("why p does nothing", () =>
        outside.text().includes("not in a project's directory"),
      );
      expect(outside.row("ours")).toBeDefined();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "groups Threads outside any project under No project, which p reaches, and peeks and opens them",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const scratch = NodePath.join(fixture.world.root, "scratch");
        NodeFS.mkdirSync(scratch, { recursive: true });
        const loose = createdThread(
          yield* fixture.world.dispatch("thread.create", {
            cwd: NodeFS.realpathSync(scratch),
            name: "loose",
            overrides: { harness: "pi", model: "openai-codex/scratch-model" },
          }),
        );
        yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "ours" });
        const tui = yield* renderTui(fixture.world, { home: "alpha" });
        yield* tui.renders("ours's row", () => tui.row("ours") !== undefined);
        expect(tui.row("loose")).toBeUndefined();

        // From inside a project, p shows every project, the Threads outside any last.
        yield* tui.press("p");
        yield* tui.renders("loose's row", () => tui.row("loose") !== undefined);
        const lines = tui.lines();
        const heading = lines.findIndex((line) => line.includes("▾ No project  1"));
        expect(heading).toBeGreaterThan(lines.findIndex((line) => line.includes("▾ alpha  1")));
        expect(lines[heading + 1]).toBe(tui.row("loose"));
        expect(tui.text()).not.toContain("~");

        // v peeks on it with no project in the request.
        yield* tui.press(KEYS.down);
        yield* tui.renders("loose selected", () => tui.row("loose")?.startsWith("▌") === true);
        yield* tui.press("v");
        yield* tui.peeked(1);
        expect(tui.rex.peeks[0]!.request).toMatchObject({
          thread: { id: loose.id, name: "loose" },
          project: null,
          cwd: loose.cwd,
        });

        // Enter opens it beside the TUI's own tab.
        yield* tui.press(KEYS.enter);
        yield* tui.rex.opened(1);
        expect(tui.rex.opens[0]!.request).toMatchObject({ project: null, cwd: loose.cwd });
        yield* tui.renders("the attach's status", () =>
          tui.text().includes("Opening loose beside the origin's tab"),
        );

        // Shown alone, as `regent tui --project ~` shows it, it is No project too.
        const alone = yield* renderTui(fixture.world, { home: "~" });
        yield* alone.renders("loose's row", () => alone.row("loose") !== undefined);
        expect(alone.lines()[0]).toMatch(/^ Regent · No project {3}Fleet {2}Inbox\b/);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps glyph, name, and badges in a narrow pane, and follows live resizes", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        world: { verbs, pi, drain },
      } = fixture;
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      yield* verbs.human.create({
        where: { project: "alpha" },
        task: "Look around.",
        name: "scout",
        parent: { ref: lead.id },
      });
      const started = single(
        yield* verbs.human.create({
          where: { project: "alpha" },
          task: "Say hi.",
          name: "greeter",
        }),
      );
      yield* drain();
      const process = yield* fixture.world.processOf(pi, started.thread.id);
      expect(process.prompts).toHaveLength(1);
      yield* piTurn(process, "hi");
      const tui = yield* renderTui(fixture.world, { columns: 40 });
      yield* tui.renders(
        "greeter's open item",
        () => tui.row("greeter")?.endsWith(" !1•") === true && / i v n /.test(tui.footer()),
      );
      // A header with no room for the tallies, a row per Thread with its glyph and its Request's
      // age, and a footer fitted to 40. The project's heading is left out, as the header names it.
      expect(tui.lines()[0]).toBe(" Regent · alpha   Fleet  Inbox 1 · 1 new");
      expect(tui.lines()[2]).toBe(tui.row("lead"));
      expect(tui.row("lead")).toMatch(/^▌ [●◐◌■○] lead\s*$/);
      expect(tui.row("scout")).toMatch(/^ {2}└ [●◐◌■○] scout +\d+[smhd]$/);
      expect(tui.row("greeter")).toMatch(/^ {2}[●◐◌■○] greeter !1•$/);
      expect(tui.row("scout")).not.toContain("Look around.");
      expect(tui.frame()).not.toContain("quit");
      expect(
        tui
          .lines()
          .filter((line) => line.trim() !== "")
          .at(-1),
        // greeter needs you, so `n` joins the hints, and at 40 only keys fit, as the spec's 40 does.
      ).toBe(` ⏎ i v n${" ".repeat(25)}? help`);
      expect(Math.max(...tui.lines().map((line) => line.length))).toBeLessThanOrEqual(40);

      // Widening the pane adds the Request and the harness; narrowing it again drops them.
      yield* tui.resize(100);
      yield* tui.renders("the Request and the harness", () =>
        / {2}Look around\.\s+pi\s+\d+[smhd]$/.test(tui.row("scout") ?? ""),
      );
      expect(tui.lines()[0]).toMatch(
        /^ Regent · alpha {3}Fleet {2}Inbox 1 · 1 new {3,}[●◐◌■] \d [a-z]/,
      );
      expect(tui.row("lead")).toMatch(/^▌ [●◐◌■○] lead\s+pi\s*$/);
      yield* tui.resize(50);
      yield* tui.renders("the narrow rows", () => !/ pi\b/.test(tui.row("lead") ?? " pi"));
      expect(tui.row("scout")).toMatch(/^ {2}└ [●◐◌■○] scout +\d+[smhd]$/);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "Attaches the selected Thread on Enter from its own block, and focuses it once open",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const {
          idleThread,
          world: { layout, regent, drain },
        } = fixture;
        const { thread } = yield* idleThread;
        const tui = yield* renderTui(fixture.world, { columns: 40 });
        yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);

        yield* tui.press(KEYS.enter);
        yield* layout.opened(1);
        const { request } = layout.opens[0]!;
        expect(request).toMatchObject({
          thread: { id: thread.id },
          origin: { block: "block:tui" },
          requestedBy: "human",
          focus: true,
        });
        // A busy status keeps to one line, cut to the pane's 40 columns.
        yield* tui.renders("the attach's status", () =>
          tui.lines().some((line) => line.startsWith(` ◌ Opening ${thread.name} in Rex session`)),
        );

        // The layout runs its command.
        const wrapper = fixture.wrapperFor(request);
        yield* wrapper.ready("block:opened");
        yield* wrapper.started;
        yield* drain();
        yield* tui.renders("the opened status", () =>
          tui.text().includes(`Opened ${thread.name}.`),
        );
        expect(tui.text()).not.toContain("Opening");

        // Enter on a Thread already open focuses its block instead of opening another.
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the focus's status", () =>
          tui.text().includes(`Focused ${thread.name}`),
        );
        yield* drain();
        expect(layout.focuses).toContain("block:opened");
        expect(layout.opens).toHaveLength(1);
        expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "running" });
      }).pipe(Effect.scoped),
  );

  it.effect("clears the opening status when the attach is cancelled before its TUI starts", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, drain, dispatch },
      } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);

      yield* tui.press(KEYS.enter);
      yield* layout.opened(1);
      yield* tui.renders("the attach's status", () =>
        tui.text().includes(`Opening ${thread.name} in Rex session alpha-rex`),
      );
      yield* tui.renders("the Thread attaching", () => /[◆◇]/.test(tui.row(thread.name) ?? ""));

      yield* paneClosesInHandoff(dispatch, thread.id);
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toBeNull();
      yield* tui.renders("the opening status cleared", () => !tui.text().includes("Opening"));
      expect(tui.text()).not.toContain("Opened");
    }).pipe(Effect.scoped),
  );

  it.effect("clears the opening status when the attach ended before the TUI had its reply", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, drain, dispatch },
      } = fixture;
      const { thread } = yield* idleThread;
      let release = () => {};
      const reply = new Promise<void>((resolve) => (release = resolve));
      const tui = yield* renderTui(fixture.world, { attachReply: reply, openingGraceMs: 50 });
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);

      yield* tui.press(KEYS.enter);
      yield* layout.opened(1);
      yield* paneClosesInHandoff(dispatch, thread.id);
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toBeNull();
      yield* tui.renders(
        "the Thread headless",
        () => tui.row(thread.name) !== undefined && !/[◆◇]/.test(tui.row(thread.name)!),
      );
      expect(tui.text()).toContain(`Opening ${thread.name}…`);

      // The fleet never shows this attach in progress after its reply, so the grace ends it.
      release();
      yield* tui.renders("the opening status cleared", () => !tui.text().includes("Opening"));
    }).pipe(Effect.scoped),
  );

  it.effect("says why an attach failed: a layout's error, or the daemon's refusal", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, drain },
      } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);

      layout.failWith = "float.sh exited with code 1: no block named block:gone";
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the layout's error", () =>
        tui.text().includes("no block named block:gone"),
      );
      expect(tui.text()).toContain(`${thread.name}'s TUI did not open`);

      // A second failure reports its own error, not the first one's.
      yield* drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
      layout.failWith = "float.sh exited with code 2: rex is not running";
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the second layout error", () =>
        tui.text().includes("rex is not running"),
      );

      // An archived Thread cannot be attached; the daemon's reason reaches the status line.
      yield* regent.archive(thread.id);
      yield* tui.press("a");
      yield* tui.renders(
        "the Thread's archived row",
        () => tui.frame().includes("+archived") && tui.row(thread.name) !== undefined,
      );
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the daemon's refusal", () =>
        tui.text().includes(`Couldn't open ${thread.name}: `),
      );
      expect(layout.opens).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("opens peek through peek_layout, and says why a peek did not open", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, configDir },
      } = fixture;
      const { thread } = yield* idleThread;
      const writeConfig = (toml: string) =>
        NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), toml);
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);

      // A peek_layout gets the peek request instead; config.toml is read at each peek.
      writeConfig(`peek_layout = ["peek-tab", "--narrow"]\n`);
      yield* tui.press("v");
      yield* tui.peeked(1);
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
      yield* tui.peeked(2);
      expect(layout.peeks[1]!.layout).toEqual([NodePath.join(configDir, "layouts", "peek.sh")]);

      // A failed peek, and a config.toml regent cannot read, say why on the status line.
      layout.failWith = "peek.sh exited with code 1: no window";
      yield* tui.press("v");
      yield* tui.renders("the failed peek's error", () =>
        tui.text().includes("Peek failed: peek.sh exited with code 1: no window"),
      );
      writeConfig(`peek_layout = 3\n`);
      yield* tui.press("v");
      yield* tui.renders("the config error", () =>
        tui.text().includes("config.toml: peek_layout: "),
      );
      expect(layout.peeks).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("outside Rex, says to run regent peek unless a peek_layout places peek", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, configDir },
      } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture.world, { block: null });
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);

      yield* tui.press("v");
      yield* tui.renders("the advice to run regent peek", () =>
        tui.text().includes(`Run regent peek alpha:${thread.name} instead.`),
      );
      expect(layout.peeks).toHaveLength(0);

      NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), `peek_layout = ["peek-tab"]\n`);
      yield* tui.press("v");
      yield* tui.peeked(1);
      expect(layout.peeks[0]).toMatchObject({ request: { origin: null }, layout: ["peek-tab"] });
    }).pipe(Effect.scoped),
  );

  it.effect("offers no key in the Fleet that stops, archives, sends, approves, or answers", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, drain },
      } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);
      expect(tui.frame()).toContain("⏎ open  v peek");
      yield* drain();
      for (const key of ["x", "d", "y", "n", "m", "r", "\u007F"]) yield* tui.press(key);
      yield* tui.renders("the context menu", () => tui.text().includes("│ Archive…"));
      yield* tui.press("\u001B");
      yield* tui.renders("the menu closed", () => !tui.text().includes("│ Archive…"));
      yield* tui.press("\t");
      yield* tui.renders("the empty Inbox", () => tui.text().includes("Nothing needs you."));
      // Tab returns to the Fleet before the next key, even within one terminal read.
      yield* tui.press("\t");
      yield* tui.press("a");
      yield* tui.renders("archived Threads shown", () => tui.frame().includes("+archived"));
      expect(tui.attaches).toEqual([]);
      expect(yield* drain()).toBe(0);
      const after = yield* regent.show(thread.id);
      expect(after).toMatchObject({ archivedAt: null, settledAt: null, mode: "headless" });
      expect(layout.opens).toHaveLength(0);
      expect(layout.peeks).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "opens a Thread in the float layout from its menu, and archives one once asked (#782)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const {
          idleThread,
          world: { layout, regent, drain },
        } = fixture;
        const { thread } = yield* idleThread;
        const { thread: other } = yield* idleThread;
        const tui = yield* renderTui(fixture.world);
        yield* tui.renders("the Threads' rows", () => tui.row(other.name) !== undefined);

        // A right click on the row opens the menu there; Open in ▸ lists the layouts.
        yield* tui.press(`\u001B[<2;10;${tui.rowOf(thread.name)}M`);
        yield* tui.renders("the menu", () => tui.text().includes("│ Open in"));
        yield* tui.press("j");
        yield* tui.press("l");
        yield* tui.renders("the layouts", () => tui.text().includes("│ float"));
        yield* tui.press("j");
        yield* tui.press("\r");
        yield* layout.opened(1);
        expect(layout.opens[0]!.layout).toBe("float");
        expect(layout.opens[0]!.request).toMatchObject({
          thread: { id: thread.id },
          origin: { block: "block:tui" },
          focus: true,
        });

        // A right click selects the other's row; Esc closes its menu; X asks on the status line.
        yield* tui.press(`\u001B[<2;10;${tui.rowOf(other.name)}M`);
        yield* tui.renders("the menu", () => tui.text().includes("│ Archive…"));
        yield* tui.press("\u001B");
        yield* tui.renders("the menu closed", () => !tui.text().includes("│ Archive…"));
        yield* tui.press("X");
        yield* tui.renders("the question", () =>
          tui.text().includes(`Archive ${other.name}? It stops`),
        );
        yield* tui.press("y");
        yield* tui.renders("the archive", () => tui.text().includes(`Archived ${other.name}.`));
        yield* drain();
        expect((yield* regent.show(other.id)).archivedAt).not.toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect("Attaches a clicked Thread with focus, in the narrow and the wide layout", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, drain },
      } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture.world, { columns: 40 });
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);
      expect(tui.written()).toContain(MOUSE_ON);

      // The wheel, motion, a release, and the middle button never open the row they are on.
      const at = tui.rowOf(thread.name);
      for (const button of [64, 65, 32, 35, 1]) {
        yield* tui.press(`\u001B[<${button};3;${at}M`);
      }
      yield* tui.press(`\u001B[<0;3;${at}m`);
      // Input is read in order, so once `a` shows, the reports before it were read too.
      yield* tui.press("a");
      yield* tui.renders(
        "archived Threads shown",
        () => tui.frame().includes("+archived") && tui.row(thread.name) !== undefined,
      );
      expect(tui.attaches).toEqual([]);
      expect(layout.opens).toHaveLength(0);

      // A click on the Thread's line attaches it, focused, from the TUI's own block.
      yield* tui.click(tui.rowOf(thread.name));
      yield* layout.opened(1);
      expect(layout.opens[0]!.request).toMatchObject({
        thread: { id: thread.id },
        origin: { block: "block:tui" },
        requestedBy: "human",
        focus: true,
      });
      const wrapper = fixture.wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready("block:opened");
      yield* wrapper.started;

      // In the wide layout too, where the click lands past the name; the Thread is open, so it is
      // focused.
      yield* tui.resize(100);
      yield* tui.renders("the wide layout", () => tui.lines()[1] === "─".repeat(100));
      yield* tui.click(tui.rowOf(thread.name), 60);
      yield* tui.renders("the focus's status", () => tui.text().includes(`Focused ${thread.name}`));
      yield* drain();
      expect(layout.focuses).toContain("block:opened");

      // Clicks off the list (the header, the footer, past the last row) do nothing.
      yield* tui.click(1);
      yield* tui.click(tui.screenRow((line) => line.endsWith("? help")));
      yield* tui.click(tui.rowOf(thread.name) + 1);
      // Input is read in order, so once `a` hides archived Threads again, the clicks were read.
      expect(tui.frame()).toContain("+archived");
      yield* tui.press("a");
      yield* tui.renders("archived Threads hidden", () => !tui.frame().includes("+archived"));
      expect(tui.attaches).toHaveLength(2);
      expect(layout.opens).toHaveLength(1);
      expect(layout.focuses).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("reads a click whose report is split across stdin chunks", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout },
      } = fixture;
      const { thread } = yield* idleThread;
      const tui = yield* renderTui(fixture.world, { columns: 40 });
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);
      const at = tui.rowOf(thread.name);
      for (const chunk of ["\u001B", "[<0;", `4;${at}`, "M"]) yield* tui.press(chunk);
      yield* layout.opened(1);
      expect(tui.attaches).toHaveLength(1);
      // Nothing of the split report reached the keys: `M` and the digits typed nothing.
      expect(tui.frame()).not.toContain("+archived");
    }).pipe(Effect.scoped),
  );

  it.effect("switches to the tab clicked in the header", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      const tui = yield* renderTui(fixture.world, { columns: 60 });
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);
      // The 1-based column of the label's second cell, inside it.
      const tabColumn = (label: string) => {
        const header = tui.lines()[0]!;
        return cells(header.slice(0, header.indexOf(label))) + 2;
      };

      yield* tui.click(1, tabColumn("Inbox"));
      yield* tui.renders("the Inbox", () => tui.text().includes("Nothing needs you."));
      expect(tui.row(thread.name)).toBeUndefined();

      yield* tui.click(1, tabColumn("Fleet"));
      yield* tui.renders("the Fleet", () => tui.row(thread.name) !== undefined);
      expect(tui.text()).not.toContain("Nothing needs you.");

      // The blank cell just left of the label is not the tab (#824).
      yield* tui.click(1, tabColumn("Inbox") - 2);
      yield* fixture.world.drain();
      expect(tui.text()).not.toContain("Nothing needs you.");
      expect(fixture.world.layout.opens).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("collapses and expands a project when its header is clicked", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        world: { verbs },
      } = fixture;
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      yield* verbs.human.create({
        where: { project: "alpha" },
        task: "Look around.",
        name: "scout",
        parent: { ref: lead.id },
      });
      const tui = yield* renderTui(fixture.world, { columns: 40, all: true });
      yield* tui.renders("scout's row", () => tui.row("scout") !== undefined);
      const header = () => tui.screenRow((line) => line.includes("alpha  2"));
      expect(tui.lines()[header() - 1]).toMatch(/^ ▾ alpha {2}2\b/);

      yield* tui.click(header());
      yield* tui.renders("alpha collapsed", () => tui.row("lead") === undefined);
      expect(tui.row("scout")).toBeUndefined();
      expect(tui.lines()[header() - 1]).toMatch(/^ ▸ alpha {2}2\b/);

      yield* tui.click(header());
      yield* tui.renders(
        "alpha expanded",
        () => tui.row("lead") !== undefined && tui.row("scout") !== undefined,
      );
      expect(fixture.world.layout.opens).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the selection in view in a short pane, and maps clicks to what is shown", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        world: { layout, verbs },
      } = fixture;
      // Never-run Threads, each born in its TUI when attached.
      const names = ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"];
      for (const name of names)
        yield* verbs.human.create({ where: { project: "alpha" }, name: name });
      // Header, 8 Threads, blank, footer: 11 lines into 8 rows leaves room for 5 list rows.
      const tui = yield* renderTui(fixture.world, { columns: 40, rows: 8 });
      yield* tui.renders("t0's row", () => tui.row("t0") !== undefined);
      expect(tui.lines()).toHaveLength(8);
      expect(tui.row("t5")).toBeUndefined();
      expect(tui.lines().at(-1)).toMatch(/^ ⏎ open {2}v peek {2}s settle +\? help$/);

      for (const name of names.slice(1)) {
        yield* tui.press(KEYS.down);
        yield* tui.renders(`${name} selected`, () => tui.row(name)?.startsWith("▌") === true);
      }
      expect(tui.row("t0")).toBeUndefined();
      expect(tui.lines()).toHaveLength(8);

      // The click reaches the daemon as t5's attach.
      yield* tui.click(tui.rowOf("t5"));
      yield* tui.renders("the attach's status", () =>
        tui.text().includes("Opening t5 in Rex session alpha-rex"),
      );
      // The status line takes list rows; the selection stays in what is left.
      yield* tui.renders("t5 selected", () => tui.row("t5")?.startsWith("▌") === true);
      expect(tui.lines()).toHaveLength(8);
      yield* layout.opened(1);
      expect(layout.opens[0]!.request.thread.name).toBe("t5");
    }).pipe(Effect.scoped),
  );

  it.effect("fits the footer whole to every width from 30 to 140, with ? help on it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      const tui = yield* renderTui(fixture.world);
      yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);
      for (let width = 30; width <= 140; width++) {
        yield* tui.resize(width);
        // `? help` ends the footer one cell from the right edge.
        yield* tui.renders(
          `the footer at ${width} columns`,
          () => cells(tui.footer()) === width - 1,
        );
        for (const line of tui.lines()) {
          expect(cells(line), `${width}: ${line}`).toBeLessThanOrEqual(width);
        }
        expect(tui.footer(), `${width}`).not.toContain("…");
        expect(tui.footer(), `${width}`).toMatch(/^ ⏎ /);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "opens help on ?, scrolls it, closes it on ? or Esc, and acts on nothing behind it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const { thread } = yield* fixture.idleThread;
        const tui = yield* renderTui(fixture.world, { columns: 48, rows: 12 });
        yield* tui.renders("the Thread's row", () => tui.row(thread.name) !== undefined);
        const shown = () => tui.frame().includes("╭─ Keys");

        yield* tui.press("?");
        yield* tui.renders("the help overlay", shown);
        expect(tui.row(thread.name)).toBeUndefined();
        expect(tui.footer()).toMatch(/^ Esc close help +\? help$/);
        // Taller than the pane, it scrolls a line at a time, and no further than its end.
        // The header and its rule, then help.
        expect(tui.lines()[2]).toMatch(/^ ╭─ Keys ─+╮$/);
        yield* tui.press("j");
        yield* tui.renders("help scrolled a line", () => /^ │ Move /.test(tui.lines()[2] ?? ""));
        for (let line = 0; line < 60; line++) yield* tui.press("j");
        yield* tui.renders("help's last line", () => tui.frame().includes("? or Esc closes"));
        // Widened, it reflows to two columns, shorter, and still ends at its last line.
        yield* tui.resize(80);
        // The box's bottom edge, which is wider in two columns.
        const bottom = () =>
          tui
            .lines()
            .find((line) => line.includes("╰"))
            ?.trim().length ?? 0;
        yield* tui.renders("help in two columns, at its end", () => bottom() > 48);
        expect(tui.frame()).toContain("? or Esc closes");
        yield* tui.resize(48);
        yield* tui.renders("help in one column, at its end", () => bottom() === 46);
        yield* tui.press("k");
        yield* tui.renders(
          "help scrolled back a line",
          () => !tui.frame().includes("? or Esc closes"),
        );

        // Enter, v, and s act on nothing while help is open.
        for (const key of [KEYS.enter, "v", "s"]) yield* tui.press(key);
        yield* tui.press("?");
        yield* tui.renders(
          "help closed on ?",
          () => !shown() && tui.row(thread.name) !== undefined,
        );
        yield* fixture.world.drain();
        expect(tui.attaches).toEqual([]);
        expect(fixture.world.layout.peeks).toEqual([]);
        expect((yield* fixture.world.regent.show(thread.id)).settledAt).toBeNull();

        // Esc closes help rather than quit; with nothing open, it quits.
        yield* tui.press("?");
        yield* tui.renders("the help overlay again", shown);
        yield* tui.press("\u001B");
        yield* tui.renders(
          "help closed on Esc",
          () => !shown() && tui.row(thread.name) !== undefined,
        );
        expect(tui.written()).not.toContain(MOUSE_OFF);
      }).pipe(Effect.scoped),
  );

  it.effect("turns mouse reporting off when it quits on q, Esc, or Ctrl-C", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      yield* fixture.idleThread;
      for (const key of ["q", "\u001B", "\u0003"]) {
        const tui = yield* renderTui(fixture.world);
        yield* waitOutsideDaemon("the TUI turns mouse reporting on", () =>
          tui.written().includes(MOUSE_ON),
        );
        expect(tui.written()).not.toContain(MOUSE_OFF);
        yield* tui.press(key);
        yield* waitOutsideDaemon("the TUI turns mouse reporting off", () =>
          tui.written().includes(MOUSE_OFF),
        );
        expect(tui.written().lastIndexOf(MOUSE_OFF)).toBeGreaterThan(
          tui.written().lastIndexOf(MOUSE_ON),
        );
      }
    }).pipe(Effect.scoped),
  );
  it.effect("lists a Thread's pending waits in the detail pane, and c cancels the oldest", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { world } = fixture;
      const a = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* world.wake(world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* world.linkOf(process);
      const started = (command: ReadonlyArray<string>) =>
        link.wait({ command }).pipe(Effect.map((result) => field(result.text, "wait_id")!));
      const first = yield* started(["gh", "pr", "checks", "12", "--watch"]);
      const second = yield* started(["gh", "run", "watch"]);
      yield* piTurn(process, "Waiting on CI.");
      yield* world.drain();

      const tui = yield* renderTui(world, { columns: 140 });
      yield* tui.renders("a's waits in its pane", () => tui.text().includes("gh run watch"));
      expect(tui.text()).toMatch(/Waits {2}c cancels the oldest/);
      expect(tui.text()).toMatch(/◐ gh pr checks 12 --watch · \d+[smhd] of 2h 0m/);
      expect(tui.footer()).toMatch(/c cancel/);

      yield* tui.press("c");
      yield* tui.renders("the cancel's outcome", () =>
        tui.text().includes("Regent stops its command"),
      );
      yield* world.drain();
      expect(world.waits.kills.map((kill) => kill.waitId)).toEqual([first]);
      yield* tui.renders("only the second wait left", () =>
        tui.text().includes("Waits  c to cancel"),
      );
      expect(tui.text()).not.toContain("gh pr checks 12");
      expect((yield* world.regent.show(a.id)).waits?.map((wait) => wait.id)).toEqual([second]);
    }).pipe(Effect.scoped),
  );
});

type ChatWorld = Effect.Success<ReturnType<typeof makeWorld>>;

const chatFrom = (world: ChatWorld, client: DaemonClient = world.client) =>
  makeChatSource({
    configDir: world.configDir,
    current: () => client,
    connect: connect(world.socketPath),
    speaker: { kind: "human" },
  });

/** The world's client, counting the commands the Daemon committed. */
const counting = (world: ChatWorld) => {
  let committed = 0;
  const client: DaemonClient = {
    ...world.client,
    dispatch: (...call) =>
      world.client.dispatch(...call).pipe(Effect.tap(() => Effect.sync(() => committed++))),
  };
  return { client, committed: () => committed };
};

describe("built-in Chat", () => {
  it.effect(
    "retries both links and restores a real selection if the visited Thread disappears",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        yield* world.dispatch("thread.create", { project: "alpha", name: "first" });
        const second = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "second" }),
        );
        yield* world.drain();
        let listener!: FeedListener;
        const tui = yield* renderTui(world, {
          chat: chatFrom(world),
          wrapFeed: (feed) => ({
            follow: (archived, next) => {
              listener = next;
              return {
                ...feed.follow(archived, next),
                retry: () => next.onEvent({ type: "update", threads: [], removed: [second.id] }),
              };
            },
          }),
        });
        yield* tui.renders("the second row", () => !!tui.row("second"));
        yield* tui.press(KEYS.down + KEYS.enter);
        yield* tui.renders("the second Chat", () => tui.prompting());
        listener.onLost({ reason: "lost", retryIn: 30 });
        yield* tui.renders("the lost Fleet", () => tui.text().includes("Fleet disconnected"));
        yield* tui.press("\u0012");
        yield* tui.renders("the missing Thread", () =>
          tui.text().includes("Thread no longer in Fleet"),
        );
        yield* tui.press("\u001b");
        yield* tui.renders("the surviving row", () => !!tui.row("first"));
        expect(tui.row("first")?.startsWith("▌")).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "scrolls shortcuts separately and returns to the same text and draft in a sidebar",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "reader" }),
        );
        const body = Array.from({ length: 32 }, (_, i) => "Stop " + (i + 1) + ".").join("\n");
        yield* world.wake(world.pi, thread.id, body);
        const tui = yield* renderTui(world, { chat: chatFrom(world), columns: 34, rows: 16 });
        yield* tui.renders("the selected Thread", () => !!tui.row("reader"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the newest line", () => tui.text().includes("Stop 32."));
        expect(tui.lines().at(-1)).toContain("^O keys");
        yield* tui.press("\u001b[200~East\nWest\u001b[201~");
        yield* tui.renders("the local draft", () => tui.text().includes("West"));
        yield* tui.press("\u001b[5~");
        yield* tui.renders(
          "a previous page",
          () => tui.text().includes("↓") && !tui.text().includes("Stop 32."),
        );
        const reading = tui.lines().slice(2, 9);
        yield* tui.press("\u000f");
        yield* tui.renders(
          "the beginning of the shortcuts",
          () => tui.text().includes("Chat keys") && tui.text().includes("Send or confirm"),
        );
        yield* tui.press("\u001b[6~");
        yield* tui.renders("the last shortcut", () => tui.text().includes("Close keys"));
        yield* tui.press("\u000f");
        yield* tui.renders(
          "the same draft",
          () => tui.text().includes("West") && !tui.text().includes("Chat keys"),
        );
        expect(tui.lines().slice(2, 9)).toEqual(reading);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reviews and confirms the Codex command in its requested directory, even outside the Thread",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          projects: { alpha: '[defaults]\nharness = "codex"\nmodel = "gpt-6-luna"\n' },
        });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "builder" }),
        );
        const proc = yield* world.wake(world.codex, thread.id);
        yield* proc.startTurn;
        yield* proc.requestApproval({
          requestId: "build",
          tool: "command",
          input: { command: "make test", cwd: "/other/project" },
          title: "Codex wants to run: make test",
        });
        yield* proc.handled;
        yield* world.drain();
        const tui = yield* renderTui(world, { chat: chatFrom(world) });
        yield* tui.renders("the pending command", () => tui.footer().includes("i inbox 1"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the command input", () => tui.text().includes("Allow command?"));
        const directories = () =>
          tui
            .lines()
            .map((line) => line.replace("│", "").trim())
            .filter((line) => line.startsWith("In  "));
        expect(directories()).toEqual(["In  /other/project"]);
        const before = tui.flushes();
        yield* tui.press("y");
        yield* tui.renders(
          "the flushed confirmation",
          () => tui.text().includes("Allow once?") && tui.flushes() > before,
        );
        expect(directories()).toEqual(["In  /other/project"]);
        for (const [width, height] of [
          [80, 12],
          [140, 10],
          [28, 11],
        ] as const) {
          yield* tui.resize(width, height);
          yield* tui.renders("the resized confirmation", () => tui.lines().length === height);
          expect(tui.text()).toContain("make test");
          expect(directories()).toEqual(["In  /other/project"]);
          expect(tui.text()).toContain("Allow once?  n cancel");
          expect(tui.text()).toContain("↵ confirm");
        }
        yield* tui.resize(28, 7);
        yield* tui.renders("the smallest confirmation", () => tui.lines().length === 7);
        expect(tui.text()).toContain("make test");
        expect(directories()).toEqual(["In  /other/project"]);
        expect(tui.text()).toContain("PgUp review");
        yield* tui.press("\u001B[5~");
        yield* tui.renders("the tool above its command", () =>
          tui.text().includes("┌ Approval · command"),
        );
        expect(tui.text()).toContain("make test");
        // Its directory is out of sight, so Enter only brings the call back.
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the call to decide again", () => tui.text().includes("y once"));
        expect(directories()).toEqual(["In  /other/project"]);
        yield* world.drain();
        expect(proc.answers).toEqual([]);
        const unarmed = tui.flushes();
        yield* tui.press("y");
        yield* tui.renders(
          "the second confirmation",
          () => tui.text().includes("Allow once?") && tui.flushes() > unarmed,
        );
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the command decision", () => tui.text().includes("Allowed once"));
        yield* world.drain();
        expect(proc.answers).toEqual([
          { requestId: "build", answer: { decision: "allow", scope: "once" } },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "settles a Message whose acknowledgement was lost, and delivers one that never left once",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        yield* world.dispatch("thread.create", { project: "alpha", name: "worker" });
        yield* world.drain();
        const { client: daemon, committed } = counting(world);
        let lose: "nothing" | "the reply" | "the command" = "the reply";
        const lost = Effect.fail(new ConnectionLost({ socketPath: world.socketPath }));
        const client: DaemonClient = {
          ...daemon,
          dispatch: (...call) => {
            if (lose === "the command") return lost;
            const sent = daemon.dispatch(...call);
            return lose === "the reply" ? sent.pipe(Effect.andThen(lost)) : sent;
          },
        };
        const tui = yield* renderTui(world, {
          chat: chatFrom(world, client),
        });
        yield* tui.renders("the worker", () => !!tui.row("worker"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the conversation", () => tui.prompting());
        const count = (text: string) => tui.text().split(text).length - 1;
        yield* tui.press("Sweep the yard");
        yield* tui.renders("the draft", () => tui.text().includes("› Sweep the yard"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("an empty composer", () => tui.prompting());
        yield* waitOutsideDaemon("the TUI's send reaches the Daemon", () => committed() === 1);
        yield* world.drain();
        expect(world.pi.prompts).toHaveLength(1);
        const proc = world.pi.processes[0]!;
        yield* proc.startTurn;
        yield* proc.endTurn("completed", "Swept.");
        yield* proc.handled;
        yield* world.drain();
        yield* tui.renders(
          "the saved Message and its answer",
          () => tui.text().includes("Swept.") && !tui.text().includes("Delivery unknown"),
        );
        expect(count("Sweep the yard")).toBe(1);

        lose = "the command";
        yield* tui.press("Rake the leaves");
        yield* tui.renders("the second draft", () => tui.text().includes("› Rake the leaves"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the unknown delivery", () => tui.text().includes("Delivery unknown"));
        yield* world.drain();
        expect(world.pi.prompts).toHaveLength(1);
        lose = "nothing";
        yield* tui.press("\u0012");
        yield* tui.press("\u0012");
        yield* tui.renders("the retry", () => !tui.text().includes("Delivery unknown"));
        yield* waitOutsideDaemon("the TUI's retry reaches the Daemon", () => committed() === 2);
        yield* world.drain();
        expect(world.pi.prompts).toHaveLength(2);
        expect(count("Rake the leaves")).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect("Escape dismisses Chat keys before leaving the draft", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
      yield* world.dispatch("thread.create", { project: "alpha", name: "reader" });
      yield* world.drain();
      const tui = yield* renderTui(world, { chat: chatFrom(world) });
      yield* tui.renders("the selected Thread", () => !!tui.row("reader"));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the conversation", () => tui.prompting());
      yield* tui.press("Unsent");
      yield* tui.renders("the draft", () => tui.text().includes("Unsent"));
      yield* tui.press("\u000f");
      yield* tui.renders("the keys", () => tui.text().includes("Chat keys"));
      expect(tui.lines().at(-1)).toContain("Esc close");
      yield* tui.press("\u001b");
      yield* tui.renders("the keys dismissed", () => !tui.text().includes("Chat keys"));
      expect(tui.text()).toContain("Unsent");
      yield* tui.press("\u001b");
      yield* tui.renders("back to the list", () => !!tui.row("reader"));
      yield* tui.press("q");
      yield* waitOutsideDaemon("q quits even immediately after Chat", () =>
        tui.written().includes(MOUSE_OFF),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "Escape repeats after Chat preserve the draft and leave a later Escape free to quit",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        yield* world.dispatch("thread.create", { project: "alpha", name: "reader" });
        yield* world.drain();
        let clock = OPENED_AT_CLOCK;
        const tui = yield* renderTui(world, { chat: chatFrom(world), now: () => clock });
        yield* tui.renders("the selected Thread", () => !!tui.row("reader"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the conversation", () => tui.prompting());
        yield* tui.press("Unsent");
        yield* tui.renders("the draft", () => tui.text().includes("Unsent"));
        yield* tui.press("\u001b");
        yield* tui.renders("the list", () => !!tui.row("reader"));
        // A second ordinary press, then a held key reporting repeat events.
        yield* tui.press("\u001b[27u");
        clock += 2_000;
        yield* tui.press("\u001b[27;1:2u");
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the reply to the next Enter",
          () => tui.written().includes(MOUSE_OFF) || tui.text().includes("Unsent"),
        );
        expect(tui.written()).not.toContain(MOUSE_OFF);
        expect(tui.text()).toContain("Unsent");
        yield* tui.press("\u001b");
        yield* tui.renders("back to the list", () => !!tui.row("reader"));
        clock += 2_000;
        yield* tui.press("\u001b");
        yield* waitOutsideDaemon("a later Escape quits", () => tui.written().includes(MOUSE_OFF));
      }).pipe(Effect.scoped),
  );

  it.effect.each(["Enter", "click", "C"])(
    "opens Chat safely with %s when config.toml is invalid",
    (key) =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        yield* world.dispatch("thread.create", { project: "alpha", name: "reader" });
        yield* world.drain();
        const path = NodePath.join(world.configDir, "config.toml");
        const visits: string[] = [];
        const tui = yield* renderTui(world, {
          chat: {
            ...chatFrom(world),
            lifecycle: {
              enter: () => {
                visits.push("enter");
                return () => visits.push("leave");
              },
              drain: async () => {},
            },
          },
        });
        yield* tui.renders("the selected Thread", () => !!tui.row("reader"));
        // The Fleet keeps serving its last good settings across an invalid edit.
        NodeFS.writeFileSync(
          path,
          'wake_budget = 0\n[tui]\nopen = "attach"\nclick = "peek"\nchat_enter = "skip"\nchat_leave = "skip"\n',
        );
        yield* key === "click"
          ? tui.click(tui.rowOf("reader"))
          : tui.press(key === "Enter" ? KEYS.enter : key);
        yield* tui.renders("the config warning", () => tui.text().includes("config.toml"));
        expect(tui.text()).toContain("‹ Fleet");
        expect(tui.text()).toContain("using defaults");
        yield* tui.press("Unsent");
        yield* tui.renders("the draft", () => tui.text().includes("Unsent"));
        yield* tui.press("\u001b");
        yield* tui.renders("the original list", () => !!tui.row("reader"));
        expect(visits).toEqual([]);
        expect(tui.attaches).toEqual([]);
        expect(tui.rex.peeks).toEqual([]);

        // A broken lifecycle entry also invalidates the pair.
        NodeFS.writeFileSync(path, '[tui]\nchat_enter = []\nchat_leave = "skip"\n');
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the draft and warning",
          () => tui.text().includes("Unsent") && tui.text().includes("config.toml"),
        );
        yield* tui.press("\u001b");
        yield* tui.renders("back to the list", () => !!tui.row("reader"));
        expect(visits).toEqual([]);

        NodeFS.writeFileSync(path, '[tui]\nchat_enter = "on"\nchat_leave = "off"\n');
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the draft without a warning",
          () => tui.text().includes("Unsent") && !tui.text().includes("config.toml"),
        );
        yield* tui.press("\u001b");
        yield* waitOutsideDaemon(
          "Chat runs the corrected pair of commands",
          () => visits.length === 2,
        );
        expect(visits).toEqual(["enter", "leave"]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the entire tool name readable on a narrow approval", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "model-a"\n' },
      });
      const thread = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
      );
      const proc = yield* world.wake(world.claude, thread.id);
      const tool = "mcp__payment_gateway__production__execute";
      yield* proc.requestApproval({ requestId: "one", tool, input: { amount: 2 } });
      yield* proc.handled;
      yield* world.drain();
      const tui = yield* renderTui(world, { chat: chatFrom(world), columns: 30, rows: 21 });
      yield* tui.renders("the selected Thread", () => !!tui.row("ours"));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the full approval request", () => tui.text().includes("amount"));
      expect(tui.text().replace(/[\s│]/g, "")).toContain(tool);
      yield* tui.resize(28, 11);
      yield* tui.renders("the narrow approval", () => tui.lines().length === 11);
      expect(tui.text()).toContain("PgUp review");
      expect(tui.text()).toContain("d deny");
      yield* tui.press("Y");
      yield* tui.renders("the narrow confirmation", () => tui.text().includes("Allow session?"));
      expect(tui.text()).toContain("n cancel");
      yield* tui.press("n");
      yield* tui.renders("the restored choices", () => tui.text().includes("y once"));
      yield* tui.press("\u001b[121;1:2u");
      yield* tui.press("\r");
      yield* tui.press("\u001b");
      yield* tui.renders("the same Thread", () => !!tui.row("ours"));
      yield* world.drain();
      expect(proc.answers).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("blocks sending a partial draft after an oversized paste", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
      yield* world.dispatch("thread.create", { project: "alpha", name: "first" });
      yield* world.drain();
      const tui = yield* renderTui(world, { chat: chatFrom(world) });
      yield* tui.renders("the Thread", () => !!tui.row("first"));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the Chat", () => tui.prompting());
      yield* tui.press("prefix");
      yield* tui.press("\u001b[200~" + "x".repeat(66_000) + "\u001b[201~");
      yield* tui.renders("the warning", () => tui.text().includes("Edit skipped"));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the blocked send", () => tui.text().includes("Edit before sending"));
      yield* world.drain();
      expect(world.pi.prompts).toEqual([]);
      expect(tui.text()).toContain("prefix");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "recovers a turn completed across a lost Chat socket exactly once and keeps the draft",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "worker" }),
        );
        const proc = yield* world.wake(world.pi, thread.id, "Start");
        yield* proc.startTurn;
        yield* proc.delta("part", "Report");
        yield* proc.handled;
        yield* world.drain();
        const proxy = yield* socketProxy(world.socketPath);
        const source = makeChatSource({
          configDir: world.configDir,
          current: () => world.client,
          connect: connect(proxy.path),
          speaker: { kind: "human" },
        });
        const tui = yield* renderTui(world, { chat: source });
        yield* tui.renders("the worker", () => !!tui.row("worker"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the initial draft response", () => tui.text().includes("Report"));
        yield* tui.press("Hold my draft");
        yield* tui.renders("the unsent draft", () => tui.text().includes("Hold my draft"));
        proxy.cutAtNext({ forward: false });
        yield* proc.delta("part", " finished");
        yield* proc.handled;
        yield* world.drain();
        yield* tui.renders("the disconnected view", () => tui.text().includes("Disconnected"));
        yield* proc.activity({ kind: "text", text: "Report finished", textId: "part" });
        yield* proc.endTurn("completed", "Report finished");
        yield* proc.handled;
        yield* world.drain();
        proxy.release();
        yield* tui.renders(
          "the recovered final",
          () => tui.text().includes("Report finished") && !tui.text().includes("Disconnected"),
        );
        expect(tui.text().match(/Report/g)).toHaveLength(1);
        expect(tui.text()).toContain("Hold my draft");
        expect(world.pi.processes).toHaveLength(1);
        expect(proc.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("acts on the new selection and keeps a paste delivered with the opening key", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
      for (const name of ["first", "second"])
        yield* world.dispatch("thread.create", { project: "alpha", name });
      yield* world.drain();
      const tui = yield* renderTui(world, { chat: chatFrom(world) });
      yield* tui.renders("the second row", () => !!tui.row("second"));
      yield* tui.press(KEYS.down + KEYS.enter + "\u001b[200~Note two\u001b[201~");
      yield* tui.renders(
        "the second conversation",
        () => tui.text().includes("second") && tui.text().includes("› Note two"),
      );
      yield* tui.press("\u001b[<0;4;1M\u001b[<0;4;1m\r");
      yield* tui.renders(
        "the second selected row",
        () => tui.row("second")?.startsWith("▌") === true,
      );
      yield* world.drain();
      expect(world.pi.prompts).toEqual([]);
      yield* tui.press("m");
      yield* tui.renders(
        "the Chat menu item",
        () => tui.text().includes("Chat") && tui.text().includes("Attach"),
      );
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the unsent draft", () => tui.text().includes("› Note two"));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "never confirms a hidden, cancelled, switched or closed approval in a burst of keys",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "model-a"\n' },
        });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
        );
        const process = yield* world.wake(world.claude, thread.id);
        yield* process.requestApproval({
          requestId: "one",
          tool: "Write",
          input: { file_path: "file.ts" },
        });
        yield* process.handled;
        yield* world.drain();
        const tui = yield* renderTui(world, { chat: chatFrom(world), columns: 42, rows: 24 });
        yield* tui.renders("the waiting approval", () => tui.footer().includes("i inbox 1"));
        yield* tui.press(KEYS.enter);
        const review = () =>
          tui.renders(
            "the approval options",
            () => tui.text().includes("file.ts") && tui.text().includes("y once"),
          );
        const choose = () =>
          Effect.gen(function* () {
            yield* review();
            yield* tui.press("Y");
            yield* tui.renders("a session choice", () =>
              tui.text().includes("Allow for this session?"),
            );
          });
        yield* choose();
        yield* tui.resize(7, 4);
        yield* tui.renders(
          "only the back hint",
          () => tui.text().includes("Esc") && !tui.text().includes("file.ts"),
        );
        yield* tui.press(KEYS.enter);
        yield* tui.press("Y");
        yield* tui.press(KEYS.enter);
        yield* tui.resize(42, 24);
        yield* choose();
        yield* tui.press("n\u001b[13u");
        yield* choose();
        yield* tui.press("\t\u001b[13u");
        yield* tui.renders("ordinary Message composer", () =>
          tui.text().includes("Tab for approval"),
        );
        yield* tui.press("\t");
        yield* choose();
        yield* tui.press("\u001b[<0;4;1M\u001b[<0;4;1m\r");
        yield* tui.renders("the original selection", () => !!tui.row("ours"));
        yield* world.drain();
        expect(process.answers).toEqual([]);
        expect(process.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "opens a scrolled Fleet selection in place, preserves a multiline draft and resizes before the next click",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        for (let i = 0; i < 12; i++) {
          yield* world.dispatch("thread.create", {
            project: "alpha",
            name: "reader-" + String(i).padStart(2, "0"),
          });
        }
        yield* world.drain();
        const { client, committed } = counting(world);
        const tui = yield* renderTui(world, {
          chat: chatFrom(world, client),
          columns: 38,
          rows: 10,
        });
        yield* tui.renders("a labeled Chat key", () => tui.footer().includes("⏎ chat"));
        yield* tui.press("G");
        yield* tui.renders(
          "the end of the fleet",
          () => tui.row("reader-11")?.startsWith("▌") === true,
        );
        const before = tui.lines().slice(2, -2);
        // Send input at the first opportunity after Ink writes a new view.
        // A reader can click or paste before React runs passive effects.
        const afterFrame = (matches: () => boolean, input: () => string) => {
          const normal = tui.app.stdout.write;
          tui.app.stdout.write = (...params) => {
            normal(...params);
            if (!matches()) return;
            tui.app.stdout.write = normal;
            const keys = input();
            queueMicrotask(() => tui.app.stdin.write(keys));
          };
        };
        afterFrame(
          () => !!tui.lines()[0]?.includes("‹ Fleet  reader-11"),
          () => "\u001b[200~Check café\n東京駅\u001b[201~",
        );
        yield* tui.press(KEYS.enter);
        yield* tui.renders("an empty conversation", () =>
          tui.text().includes("No conversation recorded"),
        );
        expect(tui.attaches).toEqual([]);
        expect(world.pi.processes).toHaveLength(0);
        yield* tui.renders("two draft lines", () => tui.text().includes("東京駅"));
        yield* tui.press(KEYS.left);
        yield* tui.press("の");
        yield* tui.renders("a wide insertion", () => tui.text().includes("東京の駅"));
        yield* tui.resize(114, 33);
        yield* tui.renders(
          "the expanded title",
          () => tui.lines()[0]?.includes("alpha / reader-11") === true,
        );
        yield* tui.resize(38, 10);
        yield* tui.renders("ten narrow lines", () => tui.lines().length === 10);
        expect(tui.written()).not.toContain(MOUSE_OFF);
        yield* tui.press("\u0014");
        yield* tui.renders("the native selection hint", () => tui.text().includes("resume mouse"));
        expect(tui.written().lastIndexOf(MOUSE_OFF)).toBeGreaterThan(
          tui.written().lastIndexOf(MOUSE_ON),
        );
        yield* tui.press("\u001b");
        yield* tui.renders(
          "the original scroll",
          () => tui.row("reader-11")?.startsWith("▌") === true,
        );
        expect(tui.lines().slice(2, -2)).toEqual(before);
        expect(tui.written().lastIndexOf(MOUSE_ON)).toBeGreaterThan(
          tui.written().lastIndexOf(MOUSE_OFF),
        );
        yield* tui.click(tui.rowOf("reader-10"));
        yield* tui.renders(
          "the different conversation",
          () => tui.lines()[0]?.includes("‹ Fleet  reader-10") === true,
        );
        expect(tui.text()).not.toContain("東京");
        afterFrame(
          () => tui.row("reader-10")?.startsWith("▌") === true,
          () => {
            const at = tui.rowOf("reader-11");
            return `\u001b[<0;3;${at}M\u001b[<0;3;${at}m`;
          },
        );
        yield* tui.click(1);
        yield* tui.renders("the saved draft", () => tui.text().includes("東京の駅"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the sent Message", () => tui.text().includes("┃ 東京の駅"));
        yield* waitOutsideDaemon("the TUI's send reaches the Daemon", () => committed() === 1);
        yield* world.drain();
        expect(world.pi.prompts).toHaveLength(1);
        expect(world.pi.prompts[0]).toContain("Check café\n東京の駅");
        expect(tui.attaches).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "opens the selected Inbox Question and answers it as a Question even when it disappears on success",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        const ours = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
        );
        const process = yield* world.wake(world.pi, ours.id);
        const link = yield* world.linkOf(process);
        yield* process.startTurn;
        yield* link.ask({ question: "Which station?" });
        yield* process.endTurn("completed", "I asked.");
        yield* process.handled;
        yield* world.drain();
        const pending = Promise.withResolvers<void>();
        let hold = false;
        yield* Effect.addFinalizer(() => Effect.sync(() => pending.resolve()));
        const tui = yield* renderTui(world, {
          chat: chatFrom(world),
          columns: 42,
          rows: 23,
          wrapInbox: (inbox) => ({
            ...inbox,
            question: async (id) => {
              const question = await inbox.question(id);
              if (hold) await pending.promise;
              return question;
            },
          }),
        });
        yield* tui.renders("one waiting item", () => tui.footer().includes("i inbox 1"));
        yield* tui.press("i");
        yield* tui.renders("the Question", () => tui.text().includes("Which station?"));
        yield* tui.click(tui.screenRow((line) => line.includes("ours") && line.includes("▌")));
        yield* tui.renders(
          "the Question in Chat",
          () => tui.text().includes("‹ Inbox") && tui.text().includes("Which station?"),
        );
        // A repeated lookup can lose the race with typing and submitting an answer.
        hold = true;
        yield* tui.press("\t\u001b[200~A separate draft\u001b[201~");
        yield* tui.renders(
          "a paste for the Message",
          () =>
            tui.text().includes("Tab for question") && tui.text().includes("› A separate draft"),
        );
        yield* tui.press("\t\u001b[13u");
        yield* tui.renders("the still unanswered Question", () =>
          tui.text().includes("Your answer…"),
        );
        expect(process.prompts).toHaveLength(1);
        yield* tui.press("Central");
        yield* tui.renders("typed answer", () => tui.text().includes("› Central"));
        expect(tui.text()).toContain("Which station?");
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the linked answer",
          () =>
            tui.text().includes("Question · ours") &&
            tui.text().includes("You  Answer") &&
            tui.text().includes("A separate draft"),
        );
        yield* world.drain();
        expect(process.prompts).toHaveLength(2);
        pending.resolve();
        expect(tui.text()).toContain("Message draft");
        expect(tui.text()).toContain("A separate draft");
        expect(process.prompts[1]).toMatch(/The answer follows\.\]\n\nCentral$/);
        expect(yield* world.regent.attention()).toEqual([]);
        yield* tui.press("\u001b");
        yield* tui.renders("the remaining Inbox", () => tui.text().includes("Nothing needs you."));
      }).pipe(Effect.scoped),
  );

  describe("a pending Question", () => {
    const waiting = Effect.fn("waiting")(function* (...questions: readonly string[]) {
      const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
      const thread = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
      );
      const process = yield* world.wake(world.pi, thread.id);
      const link = yield* world.linkOf(process);
      yield* process.startTurn;
      const asked: string[] = [];
      for (const question of questions)
        asked.push(field((yield* link.ask({ question })).text, "question_id")!);
      yield* world.drain();
      return { world, thread, process, link, asked };
    });
    const open = Effect.fn("open")(function* (world: ChatWorld, options: TuiOptions = {}) {
      const tui = yield* renderTui(world, {
        chat: chatFrom(world),
        columns: 60,
        rows: 24,
        ...options,
      });
      yield* tui.renders("the Thread", () => !!tui.row("ours"));
      return tui;
    });

    it.effect("takes coffee as the answer when it arrives in an open Chat", () =>
      Effect.gen(function* () {
        const { world, process, link } = yield* waiting();
        const tui = yield* open(world);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("a Message composer", () => tui.prompting());
        yield* link.ask({ question: "Coffee or tea?" });
        yield* tui.renders(
          "the Question as the target",
          () => tui.text().includes("Coffee or tea?") && tui.text().includes("Your answer…"),
        );
        expect(tui.text()).toContain("Answer question · Tab for message");
        yield* tui.press("coffee");
        yield* tui.renders("the typed answer", () => tui.text().includes("› coffee"));
        yield* tui.press(KEYS.enter);
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the exchange",
          () => tui.text().includes("Question · ours") && tui.text().includes("You  Answer"),
        );
        expect(tui.text()).toContain("Coffee or tea?");
        yield* tui.renders("the next Message", () => tui.prompting());
        expect(yield* world.regent.attention()).toEqual([]);
        yield* process.endTurn("completed", "Coffee it is!");
        yield* process.handled;
        yield* world.drain();
        expect(process.prompts).toHaveLength(2);
        expect(process.prompts[1]).toMatch(/The answer follows\.\]\n\ncoffee$/);
      }).pipe(Effect.scoped),
    );

    it.effect("shows a Question without moving a Message already being typed", () =>
      Effect.gen(function* () {
        const { world, link } = yield* waiting();
        const tui = yield* open(world);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("a Message composer", () => tui.prompting());
        yield* tui.press("Also check the docs");
        yield* tui.renders("the draft", () => tui.text().includes("› Also check the docs"));
        yield* link.ask({ question: "Coffee or tea?" });
        yield* tui.renders("the Question", () => tui.text().includes("Coffee or tea?"));
        expect(tui.text()).toContain("Message · Tab for question");
        expect(tui.text()).toContain("› Also check the docs");
        yield* tui.press("\u001b");
        yield* tui.renders("the Fleet", () => !!tui.row("ours"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the same draft and target",
          () =>
            tui.text().includes("› Also check the docs") &&
            tui.text().includes("Message · Tab for question") &&
            tui.text().includes("Coffee or tea?"),
        );
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the Question once the Message is sent",
          () => tui.text().includes("Your answer…") && tui.text().includes("Coffee or tea?"),
        );
        expect(tui.text()).toContain("┃ Also check the docs");
        expect(tui.text()).toContain("Answer question · Tab for message");
        expect((yield* world.regent.attention()).map((item) => item.kind)).toEqual([
          "question-unanswered",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("stays on the Message while its draft is cleared and retyped", () =>
      Effect.gen(function* () {
        const { world, link } = yield* waiting();
        const tui = yield* open(world);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("a Message composer", () => tui.prompting());
        yield* tui.press("no");
        yield* tui.renders("the draft", () => tui.text().includes("› no"));
        yield* link.ask({ question: "Coffee or tea?" });
        yield* tui.renders("the Question", () => tui.text().includes("Coffee or tea?"));
        yield* tui.press("\u007f");
        yield* tui.press("\u007f");
        yield* tui.renders(
          "an empty draft",
          () => tui.prompting() || tui.text().includes("Your answer…"),
        );
        yield* tui.press("Check the docs");
        yield* tui.renders("the new draft", () => tui.text().includes("› Check the docs"));
        expect(tui.text()).toContain("Message · Tab for question");
      }).pipe(Effect.scoped),
    );

    it.effect("remembers a chosen Message when the Question drops out on a reconnect", () =>
      Effect.gen(function* () {
        const { world } = yield* waiting("Coffee or tea?");
        let listener!: FeedListener;
        const tui = yield* open(world, {
          wrapFeed: (feed) => ({
            follow: (archived, next) => {
              listener = next;
              return feed.follow(archived, next);
            },
          }),
        });
        yield* tui.renders("one item", () => tui.footer().includes("i inbox 1"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the Question", () => tui.text().includes("Your answer…"));
        yield* tui.press("\t");
        yield* tui.renders("the Message", () => tui.prompting());
        yield* tui.press("no");
        yield* tui.renders("the draft", () => tui.text().includes("› no"));
        const [item] = yield* world.regent.attention();
        listener.onEvent({ type: "update", threads: [], removed: [], attention: [] });
        yield* tui.renders("no Question", () => !tui.text().includes("Coffee or tea?"));
        yield* tui.press("\u007f");
        yield* tui.press("\u007f");
        yield* tui.renders("an empty draft", () => tui.prompting());
        listener.onEvent({ type: "update", threads: [], removed: [], attention: [item!] });
        yield* tui.renders("the Question again", () => tui.text().includes("Coffee or tea?"));
        yield* tui.press("Check the docs");
        yield* tui.renders("the new draft", () => tui.text().includes("› Check the docs"));
        expect(tui.text()).toContain("Message · Tab for question");
      }).pipe(Effect.scoped),
    );

    it.effect("pastes after Tab into the Question that Tab leads to from a closed one", () =>
      Effect.gen(function* () {
        const { world, asked } = yield* waiting("Coffee or tea?", "Which station?");
        const tui = yield* open(world);
        yield* tui.renders("two items", () => tui.footer().includes("i inbox 2"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the first Question", () => tui.text().includes("Coffee or tea?"));
        yield* tui.press("coffee");
        yield* tui.renders("the answer", () => tui.text().includes("› coffee"));
        yield* world.verbs.human.answer({ questionId: asked[0]!, answer: "Tea." });
        yield* tui.renders("the closed Question", () => tui.text().includes("no longer open"));
        yield* tui.press("\t\u001b[200~Central\u001b[201~");
        yield* tui.renders(
          "the paste as the second answer",
          () =>
            tui.text().includes("› Central") &&
            tui.text().includes("Which station?") &&
            tui.text().includes("Answer question"),
        );
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the Question opened from the Inbox in sight and Tab reaches the other", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "model-a"\n' },
        });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
        );
        const process = yield* world.wake(world.claude, thread.id);
        const link = yield* world.linkOf(process);
        yield* link.ask({ question: "Coffee or tea?" });
        yield* link.ask({ question: "Which station?" });
        yield* process.requestApproval({
          requestId: "one",
          tool: "Write",
          input: { file_path: "one.ts" },
        });
        yield* process.handled;
        yield* world.drain();
        const tui = yield* open(world);
        yield* tui.press("i");
        yield* tui.renders("the Inbox", () => tui.text().includes("Coffee or tea?"));
        yield* tui.press(KEYS.down);
        yield* tui.press(KEYS.down);
        yield* tui.renders("the second item", () => tui.text().includes("Which station?"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the second Question", () => tui.text().includes("Question 2 of 2"));
        yield* tui.press("\t");
        yield* tui.renders("the approval", () => tui.text().includes("one.ts"));
        yield* tui.press("\t");
        yield* tui.renders(
          "the Message and its Question",
          () => tui.prompting() && tui.text().includes("Which station?"),
        );
        expect(tui.text()).toContain("Question 2 of 2");
        expect(tui.text()).toContain("Tab for question 1 of 2");
        yield* tui.press("\t");
        yield* tui.renders(
          "the first Question",
          () => tui.text().includes("Question 1 of 2") && tui.text().includes("Coffee or tea?"),
        );
      }).pipe(Effect.scoped),
    );

    it.effect("names the Question in the composer while it is scrolled out of sight", () =>
      Effect.gen(function* () {
        const { world, link } = yield* waiting();
        const body = Array.from({ length: 40 }, (_, i) => "Step " + (i + 1)).join("\n\n");
        yield* link.send({ to: "human", body });
        yield* link.ask({ question: "**Coffee** or tea?" });
        yield* world.drain();
        const tui = yield* open(world, { columns: 80 });
        yield* tui.renders("two items", () => tui.footer().includes("i inbox 2"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the Question under the history",
          () => tui.text().includes("Step 40") && tui.text().includes("Coffee or tea?"),
        );
        yield* tui.press("\u001b[5~");
        yield* tui.press("\u001b[5~");
        yield* tui.renders("earlier steps and the Question's text", () =>
          tui.lines().some((line) => line.includes("Tab for message · Coffee or tea?")),
        );
        expect(tui.text()).not.toContain("Step 40");
      }).pipe(Effect.scoped),
    );

    it.effect("drops text typed after a Tab that Chat was not open to see", () =>
      Effect.gen(function* () {
        const { world } = yield* waiting("Coffee or tea?");
        const tui = yield* open(world);
        yield* tui.renders("one item", () => tui.footer().includes("i inbox 1"));
        yield* tui.press("\u001b[13u\t\u001b[200~A note\u001b[201~");
        yield* tui.renders("the Question", () => tui.text().includes("Coffee or tea?"));
        yield* tui.renders("a composer", () => /Your answer…|› A note/.test(tui.text()));
        expect(tui.text()).not.toContain("A note");
      }).pipe(Effect.scoped),
    );

    it.effect("answers the Question first when an approval waits too", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "model-a"\n' },
        });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
        );
        const process = yield* world.wake(world.claude, thread.id);
        yield* (yield* world.linkOf(process)).ask({ question: "Coffee or tea?" });
        yield* process.requestApproval({
          requestId: "one",
          tool: "Write",
          input: { file_path: "one.ts" },
        });
        yield* process.handled;
        yield* world.drain();
        const tui = yield* open(world);
        yield* tui.renders("two items", () => tui.footer().includes("i inbox 2"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the Question",
          () => tui.text().includes("Your answer…") && tui.text().includes("Coffee or tea?"),
        );
        expect(tui.text()).toContain("Answer question · Tab for approval");
        yield* tui.press("\t");
        yield* tui.renders("the approval", () => tui.text().includes("one.ts"));
        expect(process.answers).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("moves through several Questions and keeps to a chosen Message", () =>
      Effect.gen(function* () {
        const { world, link } = yield* waiting("Coffee or tea?", "Which station?");
        const tui = yield* open(world);
        yield* tui.renders("two items", () => tui.footer().includes("i inbox 2"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the first Question",
          () => tui.text().includes("Question 1 of 2") && tui.text().includes("Coffee or tea?"),
        );
        yield* tui.press("coffee");
        yield* tui.renders("the first answer", () => tui.text().includes("› coffee"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the second Question",
          () => tui.text().includes("Which station?") && tui.text().includes("Your answer…"),
        );
        yield* tui.press("\t");
        yield* tui.renders("the chosen Message", () =>
          tui.text().includes("Message · Tab for question"),
        );
        expect(tui.text()).toContain("Which station?");
        for (const body of ["first note", "second note"]) {
          yield* tui.press(body);
          yield* tui.renders("the note", () => tui.text().includes("› " + body));
          yield* tui.press(KEYS.enter);
          yield* tui.renders("an empty Message", () => tui.prompting());
        }
        yield* link.ask({ question: "Window or aisle?" });
        yield* tui.renders(
          "the new Question",
          () => tui.text().includes("Window or aisle?") && tui.text().includes("Your answer…"),
        );
        expect((yield* world.regent.attention()).map((item) => item.kind)).toEqual([
          "question-unanswered",
          "question-unanswered",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([["answered elsewhere"], ["withdrawn"]] as const)(
      "never sends the typed answer once it is %s",
      ([how]) =>
        Effect.gen(function* () {
          const { world, thread, process, link, asked } = yield* waiting("Coffee or tea?");
          const tui = yield* open(world);
          yield* tui.renders("one item", () => tui.footer().includes("i inbox 1"));
          yield* tui.press(KEYS.enter);
          yield* tui.renders("the Question", () => tui.text().includes("Coffee or tea?"));
          yield* tui.press("coffee");
          yield* tui.renders("the answer", () => tui.text().includes("› coffee"));
          if (how === "withdrawn") yield* world.dispatch("thread.stop", {}, thread.id);
          else yield* world.verbs.human.answer({ questionId: asked[0]!, answer: "Tea." });
          yield* tui.renders("the closed Question", () =>
            tui.text().includes("Question · no longer open"),
          );
          expect(tui.text()).toContain("Coffee or tea?");
          expect(tui.text()).toContain("Unsent answer");
          if (how === "answered elsewhere") {
            yield* tui.renders("the other answer", () => tui.text().includes("Tea."));
            yield* link.ask({ question: "Which station?" });
          }
          yield* world.drain();
          yield* tui.press(KEYS.enter);
          yield* tui.renders("a refusal", () => tui.text().includes("Cannot send here"));
          expect(tui.text()).toContain("› coffee");
          yield* tui.press("\t");
          yield* tui.renders("an empty new target", () =>
            how === "withdrawn"
              ? tui.prompting()
              : tui.text().includes("Your answer…") && tui.text().includes("Which station?"),
          );
          expect(tui.text()).not.toContain("› coffee");
          if (how === "answered elsewhere") {
            yield* process.endTurn("completed", "Done.");
            yield* process.handled;
          }
          yield* world.drain();
          expect(process.prompts.join("\n")).not.toContain("coffee");
        }).pipe(Effect.scoped),
    );

    it.effect("clears only the newness of the Question read, for every TUI and later visit", () =>
      Effect.gen(function* () {
        const { world, link, asked } = yield* waiting("Coffee or tea?", "Which station?");
        const seen = Effect.map(world.regent.attention(), (items) =>
          items.map((item) => item.seenAt !== null),
        );
        const tui = yield* open(world, { columns: 80 });
        yield* tui.renders("both new", () => tui.lines()[0]!.includes("Inbox 2 · 2 new"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the first Question", () => tui.text().includes("Coffee or tea?"));
        const other = yield* open(world, { columns: 80 });
        yield* other.renders("the receipt", () => other.lines()[0]!.includes("Inbox 2 · 1 new"));
        expect(yield* seen).toEqual([true, false]);
        expect(other.row("ours")).toContain("!2•");

        // Reopened, it still asks the same Question, and Tab reads the other.
        yield* tui.press("\u001b");
        yield* tui.renders("the Fleet", () => tui.footer().includes("i inbox 2"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the first Question again", () => tui.text().includes("Coffee or tea?"));
        expect(tui.text()).toContain("Answer question");
        yield* tui.press("\t");
        yield* other.renders("nothing new", () => /Inbox 2(?! ·)/.test(other.lines()[0]!));
        expect(yield* seen).toEqual([true, true]);
        expect(other.row("ours")).toMatch(/!2(?!•)/);
        expect(other.footer()).toContain("i inbox 2");

        yield* world.verbs.human.answer({ questionId: asked[0]!, answer: "Tea." });
        yield* other.renders("one left", () => /Inbox 1(?! ·)/.test(other.lines()[0]!));
        yield* tui.press("\u001b");
        yield* tui.renders("the Fleet", () => tui.footer().includes("i inbox 1"));
        yield* link.ask({ question: "Window or aisle?" });
        yield* other.renders("the arrival", () => other.lines()[0]!.includes("Inbox 2 · 1 new"));
        expect(yield* seen).toEqual([true, false]);
      }).pipe(Effect.scoped),
    );

    it.effect("leaves the Question that Esc lands on new once the one answered is gone", () =>
      Effect.gen(function* () {
        const { world, asked } = yield* waiting("Coffee or tea?", "Which station?");
        let chosen = true;
        const unchosen: string[] = [];
        const tui = yield* open(world, {
          columns: 80,
          seenAfterMs: 0,
          wrapInbox: (inbox) => ({
            ...inbox,
            see: (ids) => {
              if (!chosen) unchosen.push(...ids);
              return inbox.see!(ids);
            },
          }),
        });
        yield* tui.press("i");
        yield* tui.renders("one seen", () => tui.lines()[0]!.includes("Inbox 2 · 1 new"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("its Chat", () => tui.text().includes("Your answer…"));
        yield* world.verbs.human.answer({ questionId: asked[0]!, answer: "Tea." });
        yield* tui.renders("it closed", () => tui.text().includes("no longer open"));
        chosen = false;
        yield* tui.press("\u001b");
        yield* tui.renders("the Inbox", () => tui.text().includes("For you · 1"));
        yield* tui.resize(81);
        yield* tui.renders("a later frame", () => tui.lines()[1]!.length === 81);
        chosen = true;
        yield* tui.press("g");
        yield* tui.renders("it seen", () => /Inbox 1(?! ·)/.test(tui.lines()[0]!));
        expect(unchosen).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("leaves what an agent's TUI shows new to the user", () =>
      Effect.gen(function* () {
        const { world } = yield* waiting("Coffee or tea?", "Which station?");
        const agents = yield* open(world, {
          columns: 80,
          seenAfterMs: 0,
          speaker: { kind: "human", unidentifiedAgent: true },
        });
        yield* agents.press("i");
        yield* agents.renders("the first Question", () => agents.text().includes("Coffee or tea?"));
        const tui = yield* open(world, { columns: 80 });
        yield* tui.press("i");
        yield* tui.press("G");
        yield* tui.renders("the user's look", () => tui.lines()[0]!.includes("Inbox 2 · 1 new"));
        expect((yield* world.regent.attention()).map((item) => item.seenAt !== null)).toEqual([
          false,
          true,
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("does not count a Question that arrives below the part being read", () =>
      Effect.gen(function* () {
        const { world, process, link } = yield* waiting();
        yield* process.endTurn("completed", "Line of history.\n\n".repeat(60));
        yield* process.handled;
        yield* world.drain();
        const reports: string[] = [];
        let frame = () => "";
        const tui = yield* open(world, {
          wrapInbox: (inbox) => ({
            ...inbox,
            see: (ids) => {
              reports.push(frame());
              return inbox.see!(ids);
            },
          }),
        });
        frame = tui.text;
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the history", () => tui.text().includes("Line of history."));
        yield* tui.press("\u001b[5~");
        yield* tui.renders("an earlier part", () => /↓ .*\d+/.test(tui.text()));
        yield* process.startTurn;
        yield* link.ask({ question: "Coffee or tea?" });
        yield* tui.renders("the new target", () => tui.text().includes("Answer question"));
        yield* tui.press("\u000c");
        yield* waitOutsideDaemon("the report", () => reports.length > 0);
        expect(reports.filter((shown) => /↓ .*\d+/.test(shown))).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps an Inbox Message as the target and still shows the Question", () =>
      Effect.gen(function* () {
        const { world, link } = yield* waiting("Coffee or tea?");
        yield* link.send({ to: "human", body: "The build passed." });
        yield* world.drain();
        const tui = yield* open(world);
        yield* tui.press("i");
        yield* tui.renders("the Inbox", () => tui.text().includes("Coffee or tea?"));
        yield* tui.press(KEYS.down);
        yield* tui.renders("the Message", () => tui.text().includes("The build passed."));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "both in Chat",
          () =>
            tui.text().includes("‹ Inbox") &&
            tui.text().includes("The build passed.") &&
            tui.text().includes("Coffee or tea?"),
        );
        expect(tui.text()).toContain("Message · Tab for question");
        expect(tui.prompting()).toBe(true);
      }).pipe(Effect.scoped),
    );
  });

  describe("a pending approval", () => {
    const waiting = Effect.fn("waiting")(function* () {
      const world = yield* makeWorld({
        projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "model-a"\n' },
      });
      const thread = createdThread(
        yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
      );
      const process = yield* world.wake(world.claude, thread.id);
      const link = yield* world.linkOf(process);
      const run = Effect.fn("run")(function* (command: string, input: object = {}) {
        yield* process.requestApproval({
          requestId: command,
          tool: "Bash",
          input: { command, cwd: "/other/project", ...input },
        });
        yield* process.handled;
        yield* world.drain();
      });
      return { world, thread, process, link, run };
    });
    const open = Effect.fn("open")(function* (
      world: ChatWorld,
      items: number,
      options: TuiOptions = {},
    ) {
      const tui = yield* renderTui(world, {
        chat: chatFrom(world),
        columns: 60,
        rows: 24,
        ...options,
      });
      yield* tui.renders("the Thread", () => !!tui.row("ours"));
      if (items) yield* tui.renders("the items", () => tui.footer().includes("i inbox " + items));
      return tui;
    });
    type Tui = Effect.Success<ReturnType<typeof open>>;
    const arm = Effect.fn("arm")(function* (tui: Tui, key: "y" | "Y") {
      const before = tui.flushes();
      yield* tui.press(key);
      yield* tui.renders(
        "the flushed confirmation",
        () =>
          tui.text().includes(key === "y" ? "Allow once?" : "Allow for this session?") &&
          tui.flushes() > before,
      );
    });

    it.effect("shows its call in an open Chat and leaves typing to the Message", () =>
      Effect.gen(function* () {
        const { world, process, run } = yield* waiting();
        const tui = yield* open(world, 0);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("a Message composer", () => tui.prompting());
        yield* run("make release");
        yield* tui.renders("the card", () => tui.text().includes("make release"));
        expect(tui.text()).toContain("┌ Approval · Bash");
        expect(tui.text()).toContain("In  /other/project");
        expect(tui.text()).toContain("└ Tab to review and decide");
        expect(tui.text()).not.toContain("d deny");
        yield* tui.press("y");
        yield* tui.press("Y");
        yield* tui.press("d");
        yield* tui.renders("ordinary text", () => tui.text().includes("› yYd"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the Message sent", () => !tui.text().includes("› yYd"));
        yield* world.drain();
        expect(process.answers).toEqual([]);
        expect(tui.text()).toContain("make release");
        yield* tui.press("\t");
        yield* tui.renders("the decision", () => tui.text().includes("d deny"));
        expect(tui.text()).not.toContain("Tab to review and decide");
        yield* arm(tui, "Y");
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the Message composer again", () =>
          tui.text().includes("Allowed for this session"),
        );
        yield* world.drain();
        expect(process.answers).toEqual([
          { requestId: "make release", answer: { decision: "allow", scope: "session" } },
        ]);
        // The history says a Bash call was allowed, never which command.
        yield* tui.renders("the closed card", () => !tui.text().includes("make release"));
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a Message begun earlier when Chat opens on an approval", () =>
      Effect.gen(function* () {
        const { world, process, run } = yield* waiting();
        const tui = yield* open(world, 0);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("Chat", () => tui.text().includes("‹ Fleet"));
        yield* tui.press("Also check the docs");
        yield* tui.renders("the draft", () => tui.text().includes("› Also check the docs"));
        yield* tui.press("\u001b");
        yield* tui.renders("the Fleet", () => !!tui.row("ours"));
        yield* run("make release");
        yield* tui.renders("one item", () => tui.footer().includes("i inbox 1"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the draft under the card",
          () => tui.text().includes("make release") && tui.text().includes("› Also check the docs"),
        );
        expect(tui.text()).toContain("└ Tab to review and decide");
        yield* world.drain();
        expect(process.answers).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect.each(["Fleet", "Inbox"] as const)(
      "shows a Question and several approvals together from %s and decides each one by itself",
      (from) =>
        Effect.gen(function* () {
          const { world, process, link, run } = yield* waiting();
          yield* run("make one");
          yield* run("make two");
          yield* link.ask({ question: "Coffee or tea?" });
          yield* world.drain();
          const tui = yield* open(world, 3);
          if (from === "Inbox") {
            yield* tui.press("i");
            yield* tui.renders("the Inbox", () => tui.text().includes("Coffee or tea?"));
          }
          yield* tui.press(KEYS.enter);
          if (from === "Fleet") {
            yield* tui.renders(
              "the Question under the first call",
              () => tui.text().includes("Coffee or tea?") && tui.text().includes("make one"),
            );
            expect(tui.text()).toContain("┌ Approval 1 of 2 · Bash");
            expect(tui.text()).toContain("Your answer…");
            yield* tui.press("yes");
            yield* tui.renders("the answer", () => tui.text().includes("› yes"));
            yield* tui.press("\t");
          }
          yield* tui.renders(
            "the first decision",
            () => tui.text().includes("‹ " + from) && tui.text().includes("d deny"),
          );
          expect(tui.text()).toContain("make one");
          yield* tui.press("\t");
          yield* tui.renders(
            "the second decision",
            () => tui.text().includes("make two") && tui.text().includes("d deny"),
          );
          expect(tui.text()).toContain("Approval 2 of 2");
          expect(tui.text()).not.toContain("make one");
          yield* arm(tui, "y");
          yield* tui.press(KEYS.enter);
          yield* tui.renders(
            "the Question and the first call",
            () => tui.text().includes("Coffee or tea?") && tui.text().includes("make one"),
          );
          // A second Enter is the Question's, never the other call's.
          yield* tui.press("\u001b[13;1:2u");
          yield* world.drain();
          expect(process.answers).toEqual([
            { requestId: "make two", answer: { decision: "allow", scope: "once" } },
          ]);
          if (from === "Fleet") expect(tui.text()).toContain("› yes");
          expect((yield* world.regent.attention()).map((item) => item.kind).sort()).toEqual([
            "approval-pending",
            "question-unanswered",
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect("counts as seen only the calls and Questions whose text is on screen", () =>
      Effect.gen(function* () {
        const { world, process, link, run } = yield* waiting();
        const body = Array.from({ length: 60 }, (_, i) => "Step " + (i + 1)).join("\n\n");
        yield* link.send({ to: "human", body });
        yield* world.drain();
        const reports: string[] = [];
        let frame = () => "";
        const tui = yield* open(world, 1, {
          columns: 80,
          wrapInbox: (inbox) => ({
            ...inbox,
            see: (ids) => {
              reports.push(frame());
              return inbox.see!(ids);
            },
          }),
        });
        frame = tui.text;
        const seen = Effect.map(world.regent.attention(), (items) =>
          items
            .filter((item) => item.kind !== "message-to-human")
            .map((item) => [item.kind, item.seenAt !== null]),
        );
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the history", () => tui.text().includes("Step 60"));
        yield* tui.press("\u001b[5~");
        yield* tui.renders("an earlier part", () => /↓ .*\d+/.test(tui.text()));
        yield* run("make one");
        yield* run("make two");
        yield* tui.renders("the calls waiting below", () =>
          tui.text().includes("Tab for approval 1 of 2"),
        );
        // Following again, the short card shows the first call. The second stays new.
        yield* tui.press("\u000c");
        yield* tui.renders("the first call", () => tui.text().includes("│ make one"));
        const other = yield* open(world, 0, { columns: 80 });
        yield* other.renders("one seen", () => /Inbox 2 · 1 new/.test(other.lines()[0]!));
        expect(yield* seen).toEqual([
          ["approval-pending", true],
          ["approval-pending", false],
        ]);
        yield* link.ask({ question: "Coffee or tea?" });
        yield* other.renders("the Question seen too", () =>
          /Inbox 3 · 1 new/.test(other.lines()[0]!),
        );
        yield* tui.renders("the Question", () => tui.text().includes("Answer question"));
        yield* tui.press("\t");
        yield* tui.press("\t");
        yield* tui.renders("the second call", () => tui.text().includes("│ make two"));
        yield* other.renders("nothing new", () => /Inbox 3(?! ·)/.test(other.lines()[0]!));
        expect(reports.filter((shown) => /↓ .*\d+/.test(shown))).toEqual([]);
        yield* world.drain();
        expect(process.answers).toEqual([]);
        expect(yield* seen).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("takes back a choice with Escape and keeps the reason for a later denial", () =>
      Effect.gen(function* () {
        const { world, process, run } = yield* waiting();
        yield* run("make release");
        const tui = yield* open(world, 1);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the decision", () => tui.text().includes("d deny"));
        yield* arm(tui, "y");
        yield* tui.press("\u001b");
        yield* tui.renders("the choices", () => tui.text().includes("d deny"));
        expect(tui.text()).toContain("‹ Fleet");
        yield* tui.press("d");
        yield* tui.renders("the reason", () => tui.text().includes("optional reason"));
        yield* tui.press("Not on Friday");
        yield* tui.renders("the typed reason", () => tui.text().includes("› Not on Friday"));
        yield* tui.press("\u001b");
        yield* tui.renders("the choices again", () => tui.text().includes("d deny"));
        yield* tui.press(KEYS.enter);
        yield* world.drain();
        expect(process.answers).toEqual([]);
        yield* tui.press("d");
        yield* tui.renders("the kept reason", () => tui.text().includes("› Not on Friday"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the denial", () => tui.text().includes("Bash · denied"));
        yield* world.drain();
        expect(process.answers).toEqual([
          { requestId: "make release", answer: { decision: "deny", reason: "Not on Friday" } },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("says where to write when a sentence is typed over the decision", () =>
      Effect.gen(function* () {
        const { world, process, run } = yield* waiting();
        yield* run("make release");
        const tui = yield* open(world, 1);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the decision", () => tui.text().includes("d deny"));
        for (const key of "yes") yield* tui.press(key);
        yield* tui.press(KEYS.enter);
        yield* world.drain();
        expect(process.answers).toEqual([]);
        yield* tui.press("\u001b[200~yes please\u001b[201~");
        yield* tui.renders("a way to write", () =>
          tui.text().includes("Enter, then y, Y or d · Tab to write a message"),
        );
        expect(tui.text()).toContain("d deny");
        yield* world.drain();
        expect(process.answers).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("never takes the end of a typed sentence as a choice", () =>
      Effect.gen(function* () {
        const { world, process, run } = yield* waiting();
        yield* run("make release");
        const tui = yield* open(world, 1);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the decision", () => tui.text().includes("d deny"));
        for (const key of "not okay") yield* tui.press(key);
        yield* tui.renders("the way out", () => tui.text().includes("Enter, then y, Y or d"));
        expect(tui.text()).not.toContain("Allow once?");
        yield* tui.press(KEYS.enter);
        yield* tui.renders("nothing sent", () => tui.text().includes("Nothing sent."));
        yield* world.drain();
        expect(process.answers).toEqual([]);
        yield* arm(tui, "y");
        yield* tui.press(KEYS.enter);
        yield* tui.renders("a deliberate choice", () => tui.text().includes("Allowed once"));
        yield* world.drain();
        expect(process.answers).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.effect.each(["while the call loads", "before Chat opens", "in a paste"] as const)(
      "keeps a sentence begun %s from ending in a choice",
      (when) =>
        Effect.gen(function* () {
          const { world, process, run } = yield* waiting();
          yield* run("make release");
          const loaded = Promise.withResolvers<void>();
          yield* Effect.addFinalizer(() => Effect.sync(() => loaded.resolve()));
          let hold = false;
          const tui = yield* open(world, 1, {
            wrapInbox: (inbox) => ({
              ...inbox,
              approval: async (id) => {
                const approval = await inbox.approval(id);
                if (hold) await loaded.promise;
                return approval;
              },
            }),
          });
          hold = true;
          yield* tui.press(when === "before Chat opens" ? "\u001b[13unot oka" : KEYS.enter);
          yield* tui.renders("the loading card", () => tui.text().includes("Loading…"));
          if (when === "while the call loads") for (const key of "not oka") yield* tui.press(key);
          if (when === "in a paste") yield* tui.press("\u001b[200~not oka\u001b[201~");
          loaded.resolve();
          yield* tui.renders("the decision", () => tui.text().includes("d deny"));
          yield* tui.press("y");
          yield* tui.renders("the way out", () => tui.text().includes("Enter, then y, Y or d"));
          yield* tui.press(KEYS.enter);
          yield* tui.renders("nothing sent", () => tui.text().includes("Nothing sent."));
          yield* world.drain();
          expect(process.answers).toEqual([]);
        }).pipe(Effect.scoped),
    );

    it.effect("wants the end of the command and its directory on screen", () =>
      Effect.gen(function* () {
        const { world, process, link, run } = yield* waiting();
        const body = Array.from({ length: 40 }, (_, i) => "Step " + (i + 1)).join("\n\n");
        yield* link.send({ to: "human", body });
        yield* run("make release");
        const tui = yield* open(world, 2);
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the decision under the history",
          () => tui.text().includes("d deny") && tui.text().includes("Step 40"),
        );
        const directoryGone = Effect.fn("directoryGone")(function* () {
          yield* tui.press("\u001b[1;5A");
          yield* tui.renders(
            "the command without its directory",
            () =>
              tui.text().includes("│ make release") && !tui.text().includes("In  /other/project"),
          );
        });
        const back = () =>
          tui.renders(
            "the whole call, undecided",
            () => tui.text().includes("In  /other/project") && tui.text().includes("d deny"),
          );
        yield* arm(tui, "y");
        yield* directoryGone();
        yield* tui.press(KEYS.enter);
        yield* back();
        yield* directoryGone();
        yield* tui.press("y");
        yield* back();
        yield* tui.press(KEYS.enter);
        yield* world.drain();
        expect(process.answers).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("starts under the command when its directory is taller than the pane", () =>
      Effect.gen(function* () {
        const { world, process, run } = yield* waiting();
        const cwd = "/" + Array.from({ length: 8 }, (_, i) => "directory-" + i).join("/");
        yield* run("make release", { cwd });
        const tui = yield* open(world, 1, { columns: 28, rows: 7 });
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the end of the directory", () => /7 +Allow Bash/.test(tui.text()));
        expect(tui.text()).not.toContain("make release");
        yield* tui.press("y");
        yield* tui.renders("the command and its directory", () =>
          /│ make release.*│ In {2}\/direc/.test(tui.text()),
        );
        expect(tui.text()).toContain("y once");
        const before = tui.flushes();
        yield* tui.press("y");
        yield* tui.renders(
          "the confirmation",
          () => tui.text().includes("Allow once?") && tui.flushes() > before,
        );
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the decision made", () => tui.text().includes("Allowed once"));
        yield* world.drain();
        expect(process.answers).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.effect("returns to a call scrolled out of sight before it can be allowed", () =>
      Effect.gen(function* () {
        const { world, process, link, run } = yield* waiting();
        const body = Array.from({ length: 60 }, (_, i) => "Step " + (i + 1)).join("\n\n");
        yield* link.send({ to: "human", body });
        yield* run("make release");
        const tui = yield* open(world, 2);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the decision", () => tui.text().includes("d deny"));
        yield* tui.renders("the history", () => tui.text().includes("Step 60"));
        const away = Effect.fn("away")(function* () {
          yield* tui.press("\u001b[5~");
          yield* tui.press("\u001b[5~");
          yield* tui.renders("only history", () => !tui.text().includes("make release"));
        });
        yield* away();
        yield* tui.press("y");
        yield* tui.renders("the call again", () => tui.text().includes("make release"));
        expect(tui.text()).toContain("d deny");
        yield* arm(tui, "y");
        yield* away();
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the call once more", () => tui.text().includes("make release"));
        expect(tui.text()).toContain("d deny");
        yield* world.drain();
        expect(process.answers).toEqual([]);
        yield* arm(tui, "y");
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the decision made", () => tui.text().includes("Allowed once"));
        yield* world.drain();
        expect(process.answers).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the command and directory beside the choices of a long request", () =>
      Effect.gen(function* () {
        const { world, run } = yield* waiting();
        const env = Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => ["KEY_" + (i + 1), "value " + (i + 1)]),
        );
        yield* run("make release", { env });
        const tui = yield* open(world, 1);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the decision", () => tui.text().includes("d deny"));
        const at = (text: string) => tui.lines().findLastIndex((line) => line.includes(text));
        expect(at("│ make release")).toBeGreaterThan(at("KEY_50"));
        expect(at("In  /other/project")).toBe(at("│ make release") + 1);
        expect(tui.text()).toContain("PgUp review");
        expect(tui.text()).not.toContain('KEY_1"');
        for (let i = 0; i < 4; i++) yield* tui.press("\u001b[5~");
        yield* tui.renders("the first field", () => tui.text().includes('KEY_1"'));
        yield* tui.press("\u000c");
        yield* tui.press("\t");
        yield* tui.renders("the short card", () =>
          tui.text().includes("└ Tab to review and decide"),
        );
        expect(tui.text()).toContain("make release");
        expect(tui.text()).not.toContain("KEY_50");
      }).pipe(Effect.scoped),
    );

    it.effect.each(["allowed elsewhere", "cancelled"] as const)(
      "sends no denial once the call is %s and keeps its reason in sight",
      (how) =>
        Effect.gen(function* () {
          const { world, thread, process, run } = yield* waiting();
          yield* run("make release");
          const tui = yield* open(world, 1);
          yield* tui.press(KEYS.enter);
          yield* tui.renders("the decision", () => tui.text().includes("d deny"));
          yield* tui.press("d");
          yield* tui.renders("the reason", () => tui.text().includes("optional reason"));
          yield* tui.press("Not on Friday");
          yield* tui.renders("the typed reason", () => tui.text().includes("› Not on Friday"));
          const [item] = yield* world.regent.attention();
          if (how === "cancelled") yield* process.withdrawApproval("make release");
          else
            yield* world.dispatch(
              "approval.answer",
              { approvalId: item!.id.split(":").at(-1)!, decision: "allow", scope: "once" },
              thread.id,
            );
          if (how === "cancelled") yield* process.handled;
          yield* world.drain();
          const answers = [...process.answers];
          yield* tui.renders("the closed call", () => tui.text().includes("no longer open"));
          expect(tui.text()).toContain("Unsent reason");
          expect(tui.text()).toContain("Not on Friday");
          yield* tui.press(KEYS.enter);
          yield* tui.renders("a refusal", () => tui.text().includes("Cannot send here"));
          yield* world.drain();
          expect(process.answers).toEqual(answers);
          expect(answers.some(({ answer }) => answer.decision === "deny")).toBe(false);
          yield* tui.press("\t");
          yield* tui.renders("an empty Message", () => !tui.text().includes("Not on Friday"));
          expect(tui.text()).not.toContain("no longer open");
        }).pipe(Effect.scoped),
    );
  });

  it.effect(
    "reviews the actual approval, ignores pasted decisions and never retargets an expired reply",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "model-a"\n' },
        });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
        );
        const process = yield* world.wake(world.claude, thread.id);
        const ask = (requestId: string) =>
          Effect.gen(function* () {
            yield* process.requestApproval({
              requestId,
              tool: "Write",
              input: { file_path: requestId + ".ts" },
            });
            yield* process.handled;
            yield* world.drain();
          });
        yield* ask("one");
        const tui = yield* renderTui(world, { chat: chatFrom(world), columns: 40, rows: 24 });
        yield* tui.renders("the approval in Fleet", () => tui.footer().includes("i inbox 1"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the actual input",
          () => tui.text().includes("one.ts") && tui.text().includes("Allow Write?"),
        );
        yield* tui.press("\u001b[200~Y\r\u001b[<0;3;1M\u001b[201~");
        yield* tui.renders("the paste refused", () => tui.text().includes("Enter, then y"));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the choices again", () => tui.text().includes("Nothing sent"));
        yield* tui.press("y");
        yield* tui.renders("a confirmation", () => tui.text().includes("Allow once?"));
        yield* world.drain();
        expect(process.answers).toEqual([]);
        yield* tui.click(tui.screenRow((line) => line.includes("one.ts")));
        yield* process.withdrawApproval("one");
        yield* process.handled;
        yield* world.drain();
        yield* ask("two");
        yield* tui.renders("a stale approval", () => tui.text().includes("no longer open"));
        expect(tui.text()).not.toMatch(/y once|Allow once|d deny/);
        yield* tui.press(KEYS.enter);
        yield* tui.renders("a stale action refused", () => tui.text().includes("Cannot send here"));
        yield* world.drain();
        expect(process.answers).toEqual([]);
        expect(process.prompts).toHaveLength(1);
        yield* tui.press("\t");
        yield* tui.renders("the message target", () => tui.text().includes("Tab for approval"));
        yield* tui.press("\t");
        yield* tui.renders(
          "the new call",
          () => tui.text().includes("two.ts") && tui.text().includes("d deny"),
        );
        yield* tui.press("d");
        yield* tui.renders("the denial editor", () => tui.text().includes("optional reason"));
        yield* tui.press("Use a test.");
        yield* tui.renders("a denial reason", () => tui.text().includes("Use a test."));
        yield* tui.press(KEYS.enter);
        yield* tui.renders("the real decision", () => tui.text().includes("Write · denied"));
        yield* world.drain();
        expect(process.answers).toEqual([
          { requestId: "two", answer: { decision: "deny", reason: "Use a test." } },
        ]);
        expect(process.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves the Inbox selection, marks only visible human correspondence and lets click select without opening",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { alpha: PI_PROJECT } });
        for (const name of ["first", "other"]) {
          const thread = createdThread(
            yield* world.dispatch("thread.create", { project: "alpha", name }),
          );
          const process = yield* world.wake(world.pi, thread.id);
          const link = yield* world.linkOf(process);
          yield* link.send({ to: "human", body: "A message from " + name });
          yield* world.drain();
        }
        const source = chatFrom(world);
        const tui = yield* renderTui(world, {
          chat: { ...source, settings: () => ({ open: "chat", click: "select" }) },
          columns: 48,
        });
        yield* tui.renders("the second Thread", () => !!tui.row("other"));
        yield* tui.press("i");
        yield* tui.renders("the Inbox", () => tui.text().includes("A message from first"));
        yield* tui.click(tui.screenRow((line) => line.includes("other") && line.includes("»")));
        yield* tui.renders("the clicked row", () =>
          tui.lines().some((line) => line.includes("other") && line.includes("▌")),
        );
        yield* tui.press(KEYS.enter);
        yield* tui.renders(
          "the Message in Chat",
          () => tui.text().includes("‹ Inbox") && tui.text().includes("A message from other"),
        );
        yield* tui.renders(
          "the receipt",
          () => tui.text().includes("other  Inbox") && !tui.text().includes("other ●"),
        );
        yield* world.drain();
        const { messages } = yield* world.query("human.inbox", { all: true });
        expect(messages.map((m) => [m.body, m.readAt !== null])).toEqual([
          ["A message from first", false],
          ["A message from other", true],
        ]);
        yield* tui.press("\u001b");
        yield* tui.renders("the nearest remaining item", () =>
          tui.lines().some((line) => line.includes("first") && line.includes("▌")),
        );
        expect(tui.attaches).toEqual([]);
      }).pipe(Effect.scoped),
  );
});
