/**
 * The TUI's states and status line (#545, #549, spec `docs/research/tui-redesign.md`, Status line
 * and states), rendered with Ink's test renderer over the real feed on a fake Daemon link: the
 * frames a Daemon cannot produce on cue, such as a lost stream and the retries after it, the
 * status line's lifetime across keys, and `n` and `N` through folds. The feed's retries run on
 * the TestClock.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { render } from "ink-testing-library";
import { createElement } from "react";
import type { FleetEvent } from "../src/fleet/fleetStream.ts";
import { App } from "../src/tui/App.ts";
import { connectionFeed, type DaemonLink } from "../src/tui/feed.ts";
import type { FleetThread } from "../src/tui/fleetModel.ts";
import type { InboxSource } from "../src/tui/inboxSource.ts";
import { cells } from "../src/tui/line.ts";
import { err, ok, type Status, statusLines } from "../src/tui/statusLine.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { NO_INBOX } from "./tuiSample.ts";

const KEYS = { down: "\u001B[B", left: "\u001B[D", enter: "\r" };

/** A fleet stream the test feeds and ends. */
type Subscription = Queue.Queue<FleetEvent<FleetThread>, Error | Cause.Done>;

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
  options: {
    readonly columns?: number;
    readonly attach?: () => Promise<Status>;
    readonly inbox?: InboxSource;
  } = {},
) =>
  Effect.gen(function* () {
    /** Every fleet stream the feed subscribed to, in order: one more after each reconnect. */
    const subscriptions: Array<Subscription> = [];
    /** Each subscription's signal, by its count: done once the feed has subscribed that often. */
    const opened: Array<Deferred.Deferred<void>> = [];
    const openedSignal = (count: number) => (opened[count - 1] ??= Deferred.makeUnsafe<void>());
    /** What each reconnect does next: fail with a reason, or connect. */
    const reconnects: Array<string | null> = [];
    let reconnected = 0;
    const link: DaemonLink = {
      subscribe: (() =>
        Stream.unwrap(
          Effect.map(Queue.unbounded<FleetEvent<FleetThread>, Error | Cause.Done>(), (queue) => {
            subscriptions.push(queue);
            Deferred.doneUnsafe(openedSignal(subscriptions.length), Effect.void);
            return Stream.fromQueue(queue);
          }),
        )) as unknown as DaemonLink["subscribe"],
      reconnect: Effect.suspend(() => {
        reconnected++;
        const failure = reconnects.shift() ?? null;
        return failure === null ? Effect.void : Effect.fail({ message: failure });
      }),
    };
    const feed = yield* connectionFeed(link);
    const latest = () => subscriptions.at(-1)!;
    let refreshed: () => Promise<Status> = () => Promise.resolve(ok("Refreshed."));
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        render(
          createElement(App, {
            feed,
            attach: options.attach ?? (() => Promise.resolve(err("unused"))),
            archive: () => Promise.resolve(err("unused")),
            move: () => Promise.resolve(err("unused")),
            layouts: () => [],
            cancelWait: () => Promise.resolve(err("unused")),
            refreshPullRequests: () => refreshed(),
            inbox: options.inbox ?? NO_INBOX,
            home: "regent",
            all: false,
            now: () => 0,
            refreshMs: 0,
          }),
        ),
      ),
      (app) => Effect.sync(() => app.unmount()),
    );
    const resize = (columns: number) =>
      Effect.sync(() => {
        Object.defineProperty(app.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(app.stdout, "rows", { value: 16, configurable: true });
        app.stdout.emit("resize");
      });
    yield* resize(options.columns ?? 80);
    const lines = () => plain(app.lastFrame() ?? "").split("\n");
    /** Waits for the feed's `count`th subscription. */
    const subscribed = (count: number) => Deferred.await(openedSignal(count));
    return {
      emit: (event: FleetEvent<FleetThread>) =>
        Effect.andThen(
          subscribed(1),
          Effect.sync(() => Queue.offerUnsafe(latest(), event)),
        ),
      /** Ends the fleet stream as a dropped connection does: with an error. */
      end: (reason: string) =>
        Effect.sync(() => Queue.failCauseUnsafe(latest(), Cause.fail(new Error(reason)))),
      subscribed,
      resize,
      /** Makes the next reconnect fail with `reason`. */
      failNextReconnect: (reason: string) => Effect.sync(() => reconnects.push(reason)),
      reconnected: () => reconnected,
      press: (key: string) => Effect.sync(() => app.stdin.write(key)),
      setRefresh: (result: () => Promise<Status>) => Effect.sync(() => (refreshed = result)),
      lines,
      renders: (what: string, check: () => boolean) =>
        waitOutsideDaemon(`the TUI renders ${what}`, check),
    };
  });

const RULE = "─".repeat(80);
const HEADER = " Regent · regent   Fleet  Inbox          ● 1 working  ◌ 1 cut off  ■ 1 approval";

describe("regent tui's states", () => {
  it.effect("says it is connecting, with no tallies, until the first snapshot", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      yield* tui.renders("connecting", () => tui.lines().join("\n").includes("Connecting"));
      expect(tui.lines().slice(0, 3)).toEqual([
        " Regent · regent   Fleet  Inbox",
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
        " Regent · regent   Fleet  Inbox",
        RULE,
        "   No Threads in regent yet.",
        // The spec's `regent create <name> "<task>"` is not regent create's syntax: the name is a flag.
        `   Start one with regent create --project regent --name <name> "<task>"`,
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
      expect(tui.lines().slice(0, 3)).toEqual([
        HEADER,
        RULE,
        " ✗ Lost the Daemon: socket closed  · retrying in 1s",
      ]);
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
      expect(tui.lines()[2]).toBe(
        " ✗ Lost the Daemon: socket closed at the far end  · retrying in 1s",
      );
      expect(tui.lines()[3]).not.toContain("far end");
    }).pipe(Effect.scoped),
  );
});

describe("regent tui once the Daemon is lost", () => {
  const footer = (tui: { readonly lines: () => ReadonlyArray<string> }) =>
    tui.lines().findLast((line) => line.endsWith("ctrl+p commands")) ?? "";
  const LATE = thread("late-arrival", "idle");

  it.effect("tries again when the clock reaches the retry, backs off, and goes live again", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      const text = () => tui.lines().join("\n");
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => text().includes("fix-peek-scroll"));

      yield* tui.end("socket closed");
      yield* tui.renders("the lost Daemon", () => text().includes("retrying in 1s"));
      expect(footer(tui).trimEnd()).toBe(
        " r reconnect now  q quit                                        ctrl+p commands",
      );
      expect(tui.reconnected()).toBe(0);

      // The first try finds no Daemon, so the next waits twice as long.
      yield* tui.failNextReconnect("No Regent daemon is listening");
      yield* TestClock.adjust("1 second");
      yield* tui.renders("the next wait", () =>
        text().includes(" ✗ Lost the Daemon: No Regent daemon is listening  · retrying in 2s"),
      );
      expect(tui.reconnected()).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* tui.renders("the countdown", () => text().includes("retrying in 1s"));
      expect(tui.reconnected()).toBe(1);

      // The second finds it: the feed follows the fleet again, and its snapshot is the tree.
      yield* TestClock.adjust("1 second");
      yield* tui.subscribed(2);
      expect(tui.reconnected()).toBe(2);
      yield* tui.renders("the try", () => text().includes("· reconnecting…"));
      yield* tui.emit({ type: "snapshot", threads: [...FLEET, LATE], attention: [] });
      yield* tui.renders("the live tree", () => text().includes("late-arrival"));
      expect(text()).not.toContain("Lost the Daemon");
      expect(tui.lines()[2]).toContain("lead");
      expect(footer(tui)).toContain("⏎ open");
    }).pipe(Effect.scoped),
  );

  it.effect("tries again at once on r", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      const text = () => tui.lines().join("\n");
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => text().includes("lead"));
      // r does nothing while the Daemon is there.
      yield* tui.press("r");
      yield* tui.end("socket closed");
      yield* tui.renders("the lost Daemon", () => text().includes("retrying in 1s"));
      expect(tui.reconnected()).toBe(0);

      yield* tui.press("r");
      yield* tui.subscribed(2);
      expect(tui.reconnected()).toBe(1);
      yield* tui.emit({ type: "snapshot", threads: [...FLEET, LATE], attention: [] });
      yield* tui.renders("the live tree", () => text().includes("late-arrival"));
      expect(text()).not.toContain("Lost the Daemon");
    }).pipe(Effect.scoped),
  );

  it.effect("asks again what the Inbox's items are about once the Daemon is back", () =>
    Effect.gen(function* () {
      let asked = 0;
      const tui = yield* renderStates({
        inbox: { ...NO_INBOX, messages: () => (asked++, Promise.resolve([])) },
      });
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => tui.lines().join("\n").includes("lead"));
      yield* tui.press("i");
      yield* tui.renders("the Inbox's first query", () => asked === 1);
      yield* tui.end("socket closed");
      yield* tui.renders("the lost Daemon", () => tui.lines().join("\n").includes("retrying"));
      yield* tui.press("r");
      yield* tui.subscribed(2);
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the Inbox's query once the Daemon is back", () => asked === 2);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps the countdown whole, and cuts a long reason or, with too little room, leaves it out",
    () =>
      Effect.gen(function* () {
        const tui = yield* renderStates({ columns: 40 });
        yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
        yield* tui.renders("the tree", () => tui.lines().join("\n").includes("lead"));
        yield* tui.end("No Regent daemon is listening on /a/long/path/daemon.sock (ENOENT).");
        yield* tui.renders("the lost Daemon", () => tui.lines()[2]?.includes("Lost") === true);
        expect(tui.lines()[2]).toBe(" ✗ Lost the Daemon  · retrying in 1s");
        yield* tui.resize(60);
        yield* tui.renders("the wider line", () => tui.lines()[2]?.includes(":") === true);
        expect(tui.lines()[2]).toBe(" ✗ Lost the Daemon: No Regent daemon is l…  · retrying in 1s");
      }).pipe(Effect.scoped),
  );
});

describe("regent tui's lost line", () => {
  it.effect("shows a short reason whole in a narrow pane", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates({ columns: 42 });
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => tui.lines().join("\n").includes("lead"));
      yield* tui.end("EOF");
      yield* tui.renders("the lost Daemon", () => tui.lines()[2]?.includes("Lost") === true);
      // 41 of the 42 cells: the reason fits, so it shows whole.
      expect(tui.lines()[2]).toBe(" ✗ Lost the Daemon: EOF  · retrying in 1s");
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

  it("breaks a failure's word too long for a line rather than cutting it", () => {
    const path = `/Users/someone/wt/${"deep/".repeat(12)}worktree-that-moved`;
    const lines = statusLines(err(`No directory at ${path}`), 30).map((line) =>
      line.map((part) => part.text).join(""),
    );
    expect(lines.every((line) => cells(line) <= 30)).toBe(true);
    // Spaces at a break are dropped, so compare without them: every character shows.
    expect(lines.join("").replace(/\s+/g, "")).toBe(`✗Nodirectoryat${path}`);
  });

  it.effect("clears a success on the next key, and keeps a failure until the next action", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      const text = () => tui.lines().join("\n");
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => text().includes("lead"));

      yield* tui.press("R");
      yield* tui.renders("the refresh's success", () => text().includes(" ✓ Refreshed."));
      yield* tui.press(KEYS.down);
      yield* tui.renders("the success cleared", () => !text().includes("Refreshed."));

      yield* tui.setRefresh(() => Promise.resolve(err("Refresh failed: no window")));
      yield* tui.press("R");
      yield* tui.renders("the refresh's failure", () =>
        text().includes(" ✗ Refresh failed: no window"),
      );
      yield* tui.press(KEYS.down);
      // Input is read in order, so once the second move shows, the keys before it were read too.
      yield* tui.press(KEYS.down);
      yield* tui.renders("the selection moved", () =>
        tui.lines().some((line) => line.startsWith("▌") && line.includes("fix-peek-scroll")),
      );
      expect(text()).toContain(" ✗ Refresh failed: no window");

      // The next action replaces it: busy while it runs.
      let release: (status: Status) => void = () => {};
      yield* tui.setRefresh(() => new Promise((resolve) => (release = resolve)));
      yield* tui.press("R");
      yield* tui.renders("the refresh running", () =>
        text().includes(" ◌ Refreshing pull requests…"),
      );
      expect(text()).not.toContain("Refresh failed");
      release(ok("Refreshed again."));
      yield* tui.renders("the second success", () => text().includes(" ✓ Refreshed again."));

      // A key clears a busy status, and the action's outcome still shows once it arrives.
      yield* tui.setRefresh(() => new Promise((resolve) => (release = resolve)));
      yield* tui.press("R");
      yield* tui.renders("the third refresh running", () => text().includes(" ◌ Refreshing"));
      yield* tui.press(KEYS.down);
      yield* tui.renders("the busy status cleared", () => !text().includes(" ◌ Refreshing"));
      release(ok("Refreshed late."));
      yield* tui.renders("the late success", () => text().includes(" ✓ Refreshed late."));
    }).pipe(Effect.scoped),
  );
});

describe("regent tui's n and N", () => {
  // lead ┬ worker !1 ── review !1
  //      └ done !1
  const TREE = [
    thread("lead", "working"),
    thread("worker", "working", { parent: "lead", attentionCount: 1 }),
    thread("review", "idle", { parent: "worker", attentionCount: 1 }),
    thread("done", "idle", { parent: "lead", attentionCount: 1 }),
  ];

  it.effect("go to the next and previous Thread that needs you, into a folded parent", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      const text = () => tui.lines().join("\n");
      const selected = (name: string) =>
        tui.renders(`${name} selected`, () =>
          tui.lines().some((line) => line.startsWith("▌") && new RegExp(` ${name}\\b`).test(line)),
        );
      yield* tui.emit({ type: "snapshot", threads: TREE, attention: [] });
      yield* tui.renders("the tree", () => text().includes("worker"));
      expect(tui.lines().findLast((line) => line.endsWith("ctrl+p commands"))).toContain(
        "n next !",
      );
      // Fold worker over review.
      yield* tui.press(KEYS.down);
      yield* selected("worker");
      yield* tui.press(KEYS.left);
      yield* tui.renders("worker folded", () => text().includes("worker +1"));
      expect(text()).not.toContain("review");

      yield* tui.press("n");
      yield* selected("review");
      expect(text()).not.toContain("worker +1");
      yield* tui.press("n");
      yield* selected("done");
      // Past the last, n wraps to the first, and N back.
      yield* tui.press("n");
      yield* selected("worker");
      yield* tui.press("N");
      yield* selected("done");
      yield* tui.press("N");
      yield* selected("review");

      yield* tui.press("g");
      yield* selected("lead");
      yield* tui.press("G");
      yield* selected("done");
    }).pipe(Effect.scoped),
  );

  it.effect("are not offered while no Thread needs you", () =>
    Effect.gen(function* () {
      const tui = yield* renderStates();
      yield* tui.emit({ type: "snapshot", threads: FLEET, attention: [] });
      yield* tui.renders("the tree", () => tui.lines().join("\n").includes("lead"));
      expect(tui.lines().findLast((line) => line.endsWith("ctrl+p commands"))).not.toContain(
        "n next",
      );
    }).pipe(Effect.scoped),
  );
});
