/**
 * `regent tui` over a feed the test drives, rendered by Ink's test renderer at a size the test
 * sets: the spec's frame tests (`tuiDetail`, `tuiInbox`) draw the sample fleet with it.
 */
import * as Effect from "effect/Effect";
import { render } from "ink-testing-library";
import { createElement } from "react";
import type { FleetEvent } from "../src/fleet/fleetStream.ts";
import { App, type FleetFeed } from "../src/tui/App.ts";
import type { ConfigFiles } from "../src/tui/configFiles.ts";
import type { ChatSource } from "../src/tui/chatSource.ts";
import type { FleetState, FleetThread } from "../src/tui/fleetModel.ts";
import type { InboxSource } from "../src/tui/inboxSource.ts";
import type { MoveRequest } from "../src/tui/move.ts";
import { MOUSE_OFF, MOUSE_ON } from "../src/tui/mouse.ts";
import { err, ok, type Status } from "../src/tui/statusLine.ts";
import { defaultTheme, type Theme, ThemeContext } from "../src/tui/theme.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { HOME_DIR, NO_INBOX, NOW } from "./tuiSample.ts";

/** The selected row's Thread name, after its bar, guides, and glyph. */
const SELECTED_NAME = /^▌ (?:[├└│] | {2})*[●◐○◌■✓] (\S+)/;

/** A frame of Chat's spinner (#885). */
export const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

/** How a Rex Program Status report starts (`programStatus.ts`). */
const PROGRAM_STATUS = "\u001B]7501;";

/** How a copy to the terminal's clipboard starts (OSC 52). */
const CLIPBOARD = "\u001B]52;c;";

export const KEYS = {
  down: "\u001B[B",
  up: "\u001B[A",
  enter: "\r",
  tab: "\t",
  pageUp: "\u001B[5~",
  pageDown: "\u001B[6~",
  home: "\u001B[H",
  end: "\u001B[F",
};

/** The frame without the ANSI styling Ink adds, each line's trailing spaces trimmed. */
const plain = (frame: string) =>
  frame
    .replace(/\u001B\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trimEnd());

/** A spec frame's lines, from its code block in the spec. */
export const specFrame = (text: string) =>
  text
    .replace(/^\n/, "")
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => line.trimEnd());

/** Ink flushes a confirmation by writing an empty chunk and awaiting its callback.
 * ink-testing-library records that as a frame and drops the callback. Returns the count so far. */
export const countFlushes = (stdout: ReturnType<typeof render>["stdout"]) => {
  const write = stdout.write;
  let flushes = 0;
  stdout.write = (chunk: string, flushed?: () => void) => {
    if (chunk) write(chunk);
    else if (flushed) flushes++;
    flushed?.();
  };
  return () => flushes;
};

/** A Chat that opens and hears nothing. */
export const QUIET_CHAT: ChatSource = {
  settings: () => null,
  speaker: "human",
  follow: () => ({
    page: () => Promise.reject(new Error("unused")),
    receipts: () => Promise.resolve([]),
    stop: () => {},
  }),
  prepare: () => () => Promise.reject(new Error("unused")),
} as unknown as ChatSource;

export interface RenderOptions {
  readonly clock?: { readonly now: () => number; readonly refreshMs: number };
  readonly all?: boolean;
  /** The TUI's own project: `regent` unless set. */
  readonly home?: string | null;
  /** Attaches succeed. Otherwise they fail with `failure`. */
  readonly attaches?: boolean;
  /** What an attach resolves with: a failure that says this. */
  readonly failure?: string;
  readonly inbox?: InboxSource;
  readonly chat?: ChatSource;
  /** `App`'s `seenAfterMs`. */
  readonly seenAfterMs?: number;
  readonly theme?: Theme;
  /** What a move resolves with. It succeeds unless set. */
  readonly moves?: Status;
  /** `App`'s `unfoldAfterMs` and `edgeScrollMs`. */
  readonly unfoldAfterMs?: number;
  readonly edgeScrollMs?: number;
  readonly configFiles?: ConfigFiles;
}

/** `regent tui` over a feed the test drives, at `columns` by `rows`, in project `regent`. */
export const renderTui = (columns: number, rows: number, options: RenderOptions = {}) =>
  Effect.gen(function* () {
    let emit: (event: FleetEvent<FleetThread>) => void = () => {};
    const feed: FleetFeed = {
      follow: (_archived, listener) => {
        emit = listener.onEvent;
        return { stop: () => {}, retry: () => {} };
      },
    };
    const attached: Array<string> = [];
    const archived: Array<string> = [];
    const moved: Array<{ readonly name: string } & MoveRequest> = [];
    const cancelled: Array<string> = [];
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        render(
          createElement(
            ThemeContext,
            { value: options.theme ?? defaultTheme },
            createElement(App, {
              feed,
              ...(options.chat ? { chat: options.chat } : {}),
              attach: (thread, layout) => {
                attached.push(layout === undefined ? thread.name : `${thread.name} in ${layout}`);
                return Promise.resolve(
                  options.attaches ? ok("Opened.") : err(options.failure ?? "unused"),
                );
              },
              archive: (thread) => {
                archived.push(thread.name);
                return Promise.resolve(ok(`Archived ${thread.name}.`));
              },
              move: (thread, request) => {
                moved.push({ name: thread.name, ...request });
                return Promise.resolve(options.moves ?? ok(`Moved ${thread.name}.`));
              },
              layouts: () => ["tab", "float"],
              cancelWait: (_thread, wait) => {
                cancelled.push(wait.id);
                return Promise.resolve(ok("Cancelled."));
              },
              refreshPullRequests: () => Promise.resolve(err("unused")),
              inbox: options.inbox ?? NO_INBOX,
              ...(options.configFiles ? { configFiles: options.configFiles } : {}),
              homeDir: HOME_DIR,
              home: options.home === undefined ? "regent" : options.home,
              all: options.all ?? false,
              ...(options.clock ?? { now: () => NOW, refreshMs: 0 }),
              ...(options.seenAfterMs === undefined ? {} : { seenAfterMs: options.seenAfterMs }),
              ...(options.unfoldAfterMs === undefined
                ? {}
                : { unfoldAfterMs: options.unfoldAfterMs }),
              ...(options.edgeScrollMs === undefined ? {} : { edgeScrollMs: options.edgeScrollMs }),
            }),
          ),
        ),
      ),
      (app) => Effect.sync(() => app.unmount()),
    );
    const flushes = countFlushes(app.stdout);
    const resize = (columns: number, rows: number) =>
      Effect.sync(() => {
        Object.defineProperty(app.stdout, "columns", { value: columns, configurable: true });
        Object.defineProperty(app.stdout, "rows", { value: rows, configurable: true });
        app.stdout.emit("resize");
      });
    yield* resize(columns, rows);
    const writes = () => app.stdout.frames as ReadonlyArray<string>;
    /** Every frame Ink wrote, not a mouse mode, Rex Program Status or copy written beside them. */
    const frames = () =>
      writes().filter(
        (write) =>
          write !== MOUSE_ON &&
          write !== MOUSE_OFF &&
          !write.startsWith(PROGRAM_STATUS) &&
          !write.startsWith(CLIPBOARD),
      );
    /** The last frame, with its styling. */
    const raw = () => frames().at(-1) ?? "";
    const lines = () => plain(raw());
    const renders = (what: string, check: () => boolean) =>
      waitOutsideDaemon(`the TUI renders ${what}`, check).pipe(
        // The frame it timed out on, to see what rendered instead.
        Effect.tapDefect(() => Effect.logError(lines().join("\n"))),
      );
    /** The selected row's line, with its accent bar. */
    const selectedLine = () => lines().find((line) => line.startsWith("▌"));
    // The feed is followed once the app has mounted.
    yield* renders("connecting", () => lines().join("\n").includes("Connecting"));
    return {
      flushes,
      attached,
      archived,
      moved,
      cancelled,
      lines,
      frames,
      /** The text of each copy to the terminal's clipboard. */
      copied: () =>
        writes()
          .filter((write) => write.startsWith(CLIPBOARD))
          .map((write) =>
            Buffer.from(write.slice(CLIPBOARD.length, -1), "base64").toString("utf8"),
          ),
      raw,
      resize,
      renders,
      selectedLine,
      emit: (state: FleetState) =>
        Effect.gen(function* () {
          yield* Effect.sync(() =>
            emit({ type: "snapshot", threads: state.threads, attention: state.attention }),
          );
          yield* renders("the tree", () => selectedLine() !== undefined);
        }),
      press: (key: string) => Effect.sync(() => app.stdin.write(key)),
      /** A mouse press and its release at a 1-based cell, as SGR mouse reporting writes them. */
      click: (column: number, row: number, button: "left" | "right" = "left") =>
        Effect.sync(() => {
          const at = `\u001B[<${button === "left" ? 0 : 2};${column};${row}`;
          app.stdin.write(`${at}M${at}m`);
        }),
      /** The left button going down at a 1-based cell. */
      hold: (column: number, row: number) =>
        Effect.sync(() => app.stdin.write(`\u001B[<0;${column};${row}M`)),
      /** The pointer moving to a 1-based cell with the left button held. */
      dragTo: (column: number, row: number) =>
        Effect.sync(() => app.stdin.write(`\u001B[<32;${column};${row}M`)),
      release: (column: number, row: number) =>
        Effect.sync(() => app.stdin.write(`\u001B[<0;${column};${row}m`)),
      /** The pointer moving to a 1-based cell with the left button held, then let go there. */
      drag: (column: number, row: number) =>
        Effect.sync(() =>
          app.stdin.write(`\u001B[<32;${column};${row}M\u001B[<0;${column};${row}m`),
        ),
      /** The pointer moving to a 1-based cell, no button held, as any-event tracking reports it. */
      move: (column: number, row: number) =>
        Effect.sync(() => app.stdin.write(`\u001B[<35;${column};${row}M`)),
      /** The wheel turned a number of notches over the list, in one read, as a trackpad sends it. */
      wheel: (direction: "up" | "down", notches = 1) =>
        Effect.sync(() =>
          app.stdin.write(`\u001B[<${direction === "up" ? 64 : 65};5;5M`.repeat(notches)),
        ),
      /** An update of the fleet after its first snapshot. */
      update: (event: Partial<Extract<FleetEvent<FleetThread>, { type: "update" }>>) =>
        Effect.sync(() => emit({ type: "update", threads: [], removed: [], ...event })),
      /** Moves the selection with ↓ or ↑ to the Thread, a row a frame. */
      select: (name: string, key: string = KEYS.down) =>
        Effect.gen(function* () {
          for (let step = 0; step < 20; step++) {
            const shown = selectedLine();
            if (shown !== undefined && SELECTED_NAME.exec(shown)?.[1] === name) return;
            app.stdin.write(key);
            yield* renders("the selection moving", () => selectedLine() !== shown);
          }
          throw new Error(`No row ${name} in:\n${lines().join("\n")}`);
        }),
    };
  });
