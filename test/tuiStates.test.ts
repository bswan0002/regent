/**
 * The TUI's states and status line (#545, spec `docs/research/tui-redesign.md`, Status line and
 * states), rendered with Ink's test renderer over a fake fleet feed: the frames a Daemon cannot
 * produce on cue, such as a lost stream, and the status line's lifetime across keys.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { render } from "ink-testing-library";
import { createElement } from "react";
import type { FleetEvent } from "../src/fleet/fleetStream.ts";
import { App, type FleetFeed } from "../src/tui/App.ts";
import type { FleetThread } from "../src/tui/fleetModel.ts";
import { err, type Status } from "../src/tui/statusLine.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const KEYS = { down: "\u001B[B", enter: "\r" };

/** The frame without the ANSI styling Ink adds. */
const plain = (frame: string) => frame.replace(/\u001B\[[0-9;]*m/g, "");

const thread = (name: string, turnState: string, fields: Partial<FleetThread> = {}) =>
  ({
    id: name,
    name,
    project: "regent",
    parent: null,
    createdAt: `2026-12-04T00:00:0${name.length % 10}Z`,
    role: "worker",
    harness: "claude",
    mode: "headless",
    turnState,
    inboxCount: 0,
    heldCount: 0,
    attentionCount: 0,
    workspace: { provider: "shared" },
    servedRequest: null,
    archivedAt: null,
    settledAt: null,
    attach: null,
    ...fields,
  }) as unknown as FleetThread;

const FLEET = [
  thread("lead", "working"),
  thread("band-dots", "cut-off"),
  thread("fix-peek-scroll", "blocked-on-approval"),
];

/** `regent tui` in project `regent` over a feed the test drives. */
const renderStates = (
  options: { readonly columns?: number; readonly attach?: () => Promise<Status> } = {},
) =>
  Effect.gen(function* () {
    let emit: (event: FleetEvent<FleetThread>) => void = () => {};
    let end: (reason: string) => void = () => {};
    const feed: FleetFeed = {
      follow: (_archived, onEvent, onEnd) => {
        emit = onEvent;
        end = onEnd;
        return () => {};
      },
    };
    let peekResult: () => Promise<string> = () => Promise.resolve("Opened peek.");
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        render(
          createElement(App, {
            feed,
            attach: options.attach ?? (() => Promise.resolve(err("unused"))),
            peek: () => peekResult(),
            settle: () => Promise.resolve({ message: "", done: true }),
            unsettle: () => Promise.resolve({ message: "", done: true }),
            home: "regent",
            all: false,
            now: () => 0,
            refreshMs: 0,
          }),
        ),
      ),
      (app) => Effect.sync(() => app.unmount()),
    );
    Object.defineProperty(app.stdout, "columns", { value: options.columns ?? 80 });
    Object.defineProperty(app.stdout, "rows", { value: 16 });
    app.stdout.emit("resize");
    const lines = () => plain(app.lastFrame() ?? "").split("\n");
    return {
      emit: (event: FleetEvent<FleetThread>) => Effect.sync(() => emit(event)),
      end: (reason: string) => Effect.sync(() => end(reason)),
      press: (key: string) => Effect.sync(() => app.stdin.write(key)),
      setPeek: (result: () => Promise<string>) => Effect.sync(() => (peekResult = result)),
      lines,
      renders: (what: string, check: () => boolean) =>
        waitOutsideDaemon(`the TUI renders ${what}`, check),
    };
  });

const RULE = "─".repeat(80);
const HEADER = " regent · regent   Fleet  Inbox          ● 1 working  ◌ 1 cut off  ■ 1 approval";

describe("regent tui's states", () => {
  it.effect("says it is connecting, with no tallies, until the first snapshot", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      yield* tui.renders("connecting", () => tui.lines().join("\n").includes("Connecting"));
      expect(tui.lines().slice(0, 3)).toEqual([
        " regent · regent   Fleet  Inbox",
        RULE,
        "   ◌ Connecting to the Daemon…",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("says how to start a Thread when the project has none", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      yield* tui.emit({ type: "snapshot", threads: [], attention: [] });
      yield* tui.renders("no Threads", () => tui.lines().join("\n").includes("No Threads"));
      expect(tui.lines().slice(0, 5)).toEqual([
        " regent · regent   Fleet  Inbox",
        RULE,
        "   No Threads in regent yet.",
        // The spec's `regent new <name> "<task>"` is not regent new's syntax: the name is a flag.
        `   Start one with regent new --project regent --name <name> "<task>"`,
        "   or press p to see every project.",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("says the Daemon is lost under the header, and keeps the last tree dimmed", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => tui.lines().join("\n").includes("fix-peek-scroll"));
      expect(tui.lines()[0]).toBe(HEADER);

      yield* tui.end("socket closed");
      yield* tui.renders("the lost Daemon", () => tui.lines()[2]?.includes("Lost") === true);
      expect(tui.lines().slice(0, 3)).toEqual([HEADER, RULE, " ✗ Lost the Daemon: socket closed"]);
      // The last tree stays. It is drawn dim, which Ink's test renderer, writing no colour, can't show.
      for (const name of ["lead", "band-dots", "fix-peek-scroll"]) {
        expect(tui.lines().some((line) => line.includes(name))).toBe(true);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("folds a reason of several lines onto one, so clicks still map to rows", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => tui.lines().join("\n").includes("lead"));
      yield* tui.end("socket closed\n  at the far end");
      yield* tui.renders("the lost Daemon", () => tui.lines()[2]?.includes("Lost") === true);
      expect(tui.lines()[2]).toBe(" ✗ Lost the Daemon: socket closed at the far end");
      expect(tui.lines()[3]).not.toContain("far end");
    }).pipe(Effect.scoped),
  );
});

describe("regent tui's status line", () => {
  it.effect("shows a failed attach above the footer's rule, wrapped whole in a narrow pane", () =>
    Effect.gen(function* () {
      const reason = "Couldn't open band-dots: the layout command exited 1 (rex: no such window)";
      const tui = yield* renderStates({
        columns: 40,
        attach: () => Promise.resolve(err(reason)),
      });
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => tui.lines().join("\n").includes("lead"));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the failure", () => tui.lines().join("\n").includes("✗ Couldn't"));
      const lines = tui.lines();
      const rule = lines.lastIndexOf("─".repeat(40));
      const status = lines.findIndex((line) => line.startsWith(" ✗ Couldn't open"));
      expect(lines.slice(status, rule).join(" ").replace(/\s+/g, " ").trim()).toBe(`✗ ${reason}`);
      expect(rule - status).toBeGreaterThan(1);
      expect(lines.slice(status, rule).join("")).not.toContain("…");
    }).pipe(Effect.scoped),
  );

  it.effect("clears a success on the next key, and keeps a failure until the next action", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      const text = () => tui.lines().join("\n");
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => text().includes("lead"));

      yield* tui.press("v");
      yield* tui.renders("the peek's success", () => text().includes(" ✓ Opened peek."));
      yield* tui.press(KEYS.down);
      yield* tui.renders("the success cleared", () => !text().includes("Opened peek."));

      yield* tui.setPeek(() => Promise.reject(new Error("no window")));
      yield* tui.press("v");
      yield* tui.renders("the peek's failure", () => text().includes(" ✗ Peek failed: no window"));
      yield* tui.press(KEYS.down);
      // Input is read in order, so once the second move shows, the keys before it were read too.
      yield* tui.press(KEYS.down);
      yield* tui.renders("the selection moved", () =>
        tui.lines().some((line) => line.startsWith("›") && line.includes("fix-peek-scroll")),
      );
      expect(text()).toContain(" ✗ Peek failed: no window");

      // The next action replaces it: busy while it runs.
      let release: (message: string) => void = () => {};
      yield* tui.setPeek(() => new Promise((resolve) => (release = resolve)));
      yield* tui.press("v");
      yield* tui.renders("the peek running", () =>
        text().includes(" ◌ Opening peek on fix-peek-scroll…"),
      );
      expect(text()).not.toContain("Peek failed");
      release("Opened peek again.");
      yield* tui.renders("the second success", () => text().includes(" ✓ Opened peek again."));

      // A key clears a busy status, and the action's outcome still shows once it arrives.
      yield* tui.setPeek(() => new Promise((resolve) => (release = resolve)));
      yield* tui.press("v");
      yield* tui.renders("the third peek running", () => text().includes(" ◌ Opening peek"));
      yield* tui.press(KEYS.down);
      yield* tui.renders("the busy status cleared", () => !text().includes(" ◌ Opening peek"));
      release("Opened peek late.");
      yield* tui.renders("the late success", () => text().includes(" ✓ Opened peek late."));
    }).pipe(Effect.scoped),
  );
});
