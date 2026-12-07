/**
 * What `regent attach --here` shows while it waits for the handoff (#501): what the handoff waits
 * for, followed on `thread.peek`, and what Ctrl-C and closing the pane do. t3code has no
 * counterpart (ADR-0003): it never hands a session to a terminal UI.
 */
import type { PeekEvent } from "../headless/operations.ts";

export interface WaitState {
  /** The Thread as `project:name`. */
  readonly thread: string;
  /** The headless turn is running, so the handoff waits for it to stop. */
  readonly working: boolean;
  /** The tool call under way, the latest started: its name and input, as its driver gave them. */
  readonly tool:
    | { readonly tool: string; readonly summary: string; readonly startedAt: number }
    | undefined;
  /** Ctrl-C asked for the turn to stop now. */
  readonly hurried: boolean;
  /** When the wrapper began to wait, in epoch ms. */
  readonly since: number;
}

export const initialWait = (thread: string, now: number): WaitState => ({
  thread,
  working: false,
  tool: undefined,
  hurried: false,
  since: now,
});

/** The wait after one peek event, received at `now`. */
export const followPeek = (state: WaitState, event: PeekEvent, now: number): WaitState => {
  switch (event.type) {
    case "snapshot":
      return {
        ...state,
        working: event.turnState === "working" || event.turnState === "blocked-on-approval",
        tool:
          event.tool === undefined
            ? undefined
            : {
                tool: event.tool.tool,
                summary: event.tool.summary,
                startedAt: event.tool.startedAt,
              },
      };
    case "turn-started":
      return { ...state, working: true };
    case "turn-ended":
      return { ...state, working: false, tool: undefined };
    case "activity":
      if (event.kind === "tool-started") {
        return {
          ...state,
          working: true,
          tool: { tool: event.tool, summary: event.summary, startedAt: now },
        };
      }
      if (event.kind === "tool-ended") return { ...state, tool: undefined };
      if (event.kind === "awaiting-tool-boundary") return { ...state, working: true };
      return state;
    default:
      return state;
  }
};

/** `1m 12s`, `12s`. */
export const elapsed = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds % 60}s`;
};

/** Text on one line, cut to `max` characters. */
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/** A JSON string's `"command"` field. The drivers cut the input short, so it may not parse. */
const COMMAND = /"command"\s*:\s*"((?:[^"\\]|\\.)*)/;

/**
 * The tool call as the user would name it: a shell command as itself, any other tool by its name
 * and input. The drivers give the input as JSON, cut to 200 characters.
 */
export const describeTool = (tool: string, summary: string) => {
  const command = COMMAND.exec(summary)?.[1];
  if (command === undefined) return `${tool} ${summary}`;
  try {
    return JSON.parse(`"${command}"`) as string;
  } catch {
    // Cut inside an escape.
    return command;
  }
};

const SUMMARY_MAX = 72;

/** The fewest characters of a command a narrow pane still shows. */
const COMMAND_MIN = 12;

/**
 * What the pane says about the wait: `key` changes only when the sentence does, not its time.
 * Within `width` columns, when given, the command is shortened first, so its time stays in view.
 */
export const statusLine = (state: WaitState, now: number, width?: number) => {
  const { thread } = state;
  const fit = (text: string) =>
    width === undefined || text.length <= width ? text : oneLine(text, Math.max(width, 1));
  if (!state.working) return { key: "opening", text: fit(`Opening ${thread}…`) };
  if (state.hurried) return { key: "stopping", text: fit(`Stopping ${thread}'s turn now…`) };
  if (state.tool !== undefined) {
    const command = oneLine(describeTool(state.tool.tool, state.tool.summary), SUMMARY_MAX);
    const prefix = `Waiting for ${thread}'s current command to finish: `;
    const suffix = ` (${elapsed(now - state.tool.startedAt)})`;
    const room =
      width === undefined ? command.length : Math.max(width - prefix.length - suffix.length, 0);
    const shown = command.length <= room ? command : oneLine(command, Math.max(room, COMMAND_MIN));
    return { key: `tool:${command}`, text: fit(`${prefix}${shown}${suffix}`) };
  }
  return {
    key: "step",
    text: fit(`Waiting for ${thread} to finish its current step (${elapsed(now - state.since)})`),
  };
};

/** What Ctrl-C and closing the pane do, shown while the handoff waits for a running turn. */
export const hintLine = (thread: string) =>
  `Ctrl-C: stop the command now and open. Close this pane: cancel, and ${thread} keeps working headless.`;

export interface PaneOutput {
  readonly write: (text: string) => void;
  /** A terminal: the status line is rewritten in place. Otherwise each new sentence is a line. */
  readonly isTTY: boolean;
  /**
   * The terminal's width, read at each render. The rewritten line must not wrap: a carriage return
   * goes back to the start of its last row only, so each rewrite would leave the rows above.
   */
  readonly columns?: () => number | undefined;
}

/**
 * Prints the wait. `Opening …` at once; once a running turn is seen, the hint, then the status
 * line, kept current by `render`. `close` ends the line so the TUI starts on a fresh one.
 */
export const makeWaitingPane = (output: PaneOutput, thread: string, now: number) => {
  let state = initialWait(thread, now);
  let hinted = false;
  let shown: string | undefined;
  let open = false;
  let silent = false;
  const write = (text: string) => {
    if (!silent) output.write(text);
  };
  const render = (at: number) => {
    const columns = output.isTTY ? output.columns?.() : undefined;
    // One short of the width: a line that fills it wraps on some terminals.
    const line = statusLine(state, at, columns === undefined ? undefined : columns - 1);
    if (state.working && !hinted && !state.hurried) {
      hinted = true;
      if (open) write("\n");
      write(`${hintLine(thread)}\n`);
      open = false;
      shown = undefined;
    }
    if (output.isTTY) {
      if (line.text === shown) return;
      write(`${open ? "\r\u001b[K" : ""}${line.text}`);
      open = true;
      shown = line.text;
      return;
    }
    if (line.key === shown) return;
    write(`${line.text}\n`);
    shown = line.key;
  };
  render(now);
  return {
    update: (change: (state: WaitState) => WaitState, at: number) => {
      state = change(state);
      render(at);
    },
    render,
    /** The terminal hung up: writing to it now would fail. */
    hangUp: () => {
      silent = true;
    },
    close: () => {
      if (open) write("\n");
      open = false;
    },
  };
};

export type WaitingPane = ReturnType<typeof makeWaitingPane>;
