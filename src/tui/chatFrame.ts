/** Narrow first. Keep the destination and the current reply action visible at every width. */
import { NO_PROJECT } from "../threads/vocabulary.ts";
import type { FleetThread } from "./fleetModel.ts";
import { safeChatText } from "./chatMarkdown.ts";
import { cells, clipLine, clipMiddle, flat, type Line, type Seg, seg } from "./line.ts";
import { PALETTE_HINT, PALETTE_KEY } from "./footer.ts";
import { chatHelpEntries } from "./bindings.ts";
import { STATE_GLYPHS, STATE_ROLES } from "./rows.ts";
import { activeTab } from "./header.ts";
import type { Role } from "./theme.ts";

export const oneLine = (value: string) => flat(safeChatText(value));

const joined = (left: Line, right: Line, width: number): Line => {
  const room = width - cells(right) - cells(left);
  return room < 1
    ? clipLine(left, width, { ellipsis: true })
    : [...left, seg(" ".repeat(room)), ...right];
};

export const chatTitle = (
  thread: FleetThread,
  from: string,
  width: number,
  offline: boolean,
  hovered: boolean,
) => {
  const back = activeTab(width < 24 ? "‹" : "‹ " + from);
  const prefix: Line = [hovered ? { ...back, tint: "hover" } : back, seg("  ")];
  const status = thread.archivedAt
    ? "archived"
    : offline
      ? "offline"
      : thread.turnState === "blocked-on-approval"
        ? "approval"
        : thread.turnState;
  const name = oneLine(thread.name);
  const harness = oneLine(thread.harness);
  const project = oneLine(thread.project);
  const state = seg(
    status,
    offline || status === "approval" || status === "cut-off"
      ? "warn"
      : status === "working"
        ? "ok"
        : "muted",
  );
  const native = thread.mode === "attached" ? " · attached" : "";
  const details = [seg(harness + native + " · ", "muted"), state];
  const room = width - cells(prefix);
  const right =
    room >= cells(details) + Math.min(cells(name), 15) + 3
      ? details
      : room >= cells(name) + cells(state.text) + 3
        ? [state]
        : [];
  const available = room - (right.length ? cells(right) + 2 : 0);
  const context =
    project &&
    project !== NO_PROJECT &&
    available >= cells(name) + cells(project) + 5 &&
    width >= 56
      ? project + " / "
      : "";
  return {
    back: cells(back.text),
    line: joined(
      [
        ...prefix,
        seg(context, "muted"),
        seg(clipMiddle(name, available - cells(context)), "text", true),
      ],
      right,
      width,
    ),
  };
};

export const ruleLine = (
  width: number,
  text: string,
  role: Role = "muted",
  edge: Role = "faint",
): Line => {
  if (!text) return [seg("─".repeat(width), edge)];
  const clipped = clipLine([seg(oneLine(text), role)], width, { ellipsis: true });
  const fill = width - cells(clipped) - 1;
  return fill > 0 ? [...clipped, seg(" " + "─".repeat(fill), edge)] : clipped;
};

/** Where the reader is above the newest line. Null when newer pages are not loaded. */
export interface Behind {
  readonly lines: number | null;
}

/** The composer's upper edge: what it answers, then the way back to the newest line. */
export const composerRule = (width: number, context: string, behind: Behind | undefined) => {
  const label = oneLine(context);
  if (!behind) return { line: ruleLine(width, label, "muted", "muted"), jump: null };
  const count = behind.lines;
  const forms = [
    "↓ Jump to latest" +
      (count === null ? "" : ` · ${count} line${count === 1 ? "" : "s"}`) +
      " · Ctrl+L",
    "↓ Latest" + (count === null ? "" : " · " + count) + " · ^L",
    "↓ " + (count === null ? "" : count + " · ") + "^L",
  ];
  const taken = label ? cells(label) + 2 : 0;
  const jump = forms.find((form) => taken + cells(form) + 2 <= width) ?? forms.at(-1)!;
  const start = Math.max(0, width - cells(jump));
  return {
    line: [
      ...(start > 1 ? [...ruleLine(start - 1, label, "muted", "muted"), seg(" ")] : []),
      seg(jump, "action", true),
    ],
    jump: { start, end: start + cells(jump) },
  };
};

/** Parts of the last row are this far apart, as Fleet's hints are. */
const GAP = "  ";

/** A key and what it does, or several such labels, the fullest first. */
export type KeyHint = string | readonly string[];

/** The fullest labels that all fit in `room`, or the shortest. */
const fittedLabels = (room: number, hints: readonly KeyHint[]) => {
  const forms = hints.map((hint) => (typeof hint === "string" ? [hint] : hint));
  const tiers = Math.max(1, ...forms.map((each) => each.length));
  const at = (tier: number) => forms.map((each) => each[Math.min(tier, each.length - 1)]!);
  const fits = (labels: readonly string[]) => cells(labels.join(GAP)) <= room;
  return Array.from({ length: tiers }, (_, tier) => at(tier)).find(fits) ?? at(tiers - 1);
};

/** The keys after a status, which leaves room for the first one: what Enter does. */
const hintLine = (width: number, labels: readonly string[], status: Line) => {
  const room = width - (labels[0] ? cells(labels[0]) + 2 : 0);
  const line: Seg[] = [...clipLine(status, Math.max(0, room), { ellipsis: true })];
  for (const label of labels) {
    const [key, ...words] = label.split(" ");
    const more = [
      seg(key!, "hintKey", true),
      seg(words.length ? " " + words.join(" ") : "", "muted"),
    ];
    const pad = line.length ? "  " : "";
    if (line.length && cells(line) + pad.length + cells(more) > width) continue;
    line.push(seg(pad), ...more);
  }
  return clipLine(line, width);
};

const beside = (a: Line, b: Line): Line =>
  a.length && b.length ? [...a, seg(GAP), ...b] : [...a, ...b];

/** The fewest cells that show a useful start of what a Thread waits for. */
const REASON_MIN = 24;

interface Waiting {
  /** What for, or empty when that is not known. */
  readonly reason: string;
  /** Not for a screen reader, which the word serves better. */
  readonly glyph: boolean;
}

/** The still `◐ Waiting` and what for, as far as `room` allows. */
const waitingLine = (room: number, { reason, glyph }: Waiting): Line => {
  const mark = glyph ? [seg(STATE_GLYPHS.waiting, STATE_ROLES.waiting), seg(" ")] : [];
  const whole = [...mark, seg("Waiting" + (reason && " for " + reason), "muted")];
  if (cells(whole) <= room) return whole;
  if (room >= REASON_MIN) return clipLine(whole, room, { ellipsis: true });
  const short = [...mark, seg("Waiting", "muted")];
  return cells(short) <= room ? short : [];
};

/** Chat's last row: what it says now, and Fleet's `ctrl+p commands` flush right. */
export const keyLine = (
  width: number,
  now: {
    readonly hints: readonly KeyHint[];
    /** Whether to end in the palette's hint. */
    readonly reminders: boolean;
    /** Whether to offer a new line, where every other part leaves it room. */
    readonly newline: boolean;
    readonly status: Line;
    /** Null unless the Thread waits. It takes only the room every other part leaves. */
    readonly waiting: Waiting | null;
    /** The pointer is on the palette's hint. */
    readonly hovered: boolean;
  },
) => {
  const beforePin = (pin: Line) => width - cells(pin) - GAP.length;
  const whole = beside(
    now.status,
    hintLine(
      Infinity,
      now.hints.map((hint) => (typeof hint === "string" ? hint : hint[0]!)),
      [],
    ),
  );
  // The palette's hint shortens first, then what is beside it. Only what Enter does outlasts it.
  const tight = fittedLabels(beforePin(PALETTE_KEY), now.hints);
  const pin = !now.reminders
    ? undefined
    : cells(whole) <= beforePin(PALETTE_HINT)
      ? PALETTE_HINT
      : cells(tight[0] ?? "") <= beforePin(PALETTE_KEY)
        ? PALETTE_KEY
        : undefined;
  const room = pin ? beforePin(pin) : width;
  const needed = hintLine(room, fittedLabels(room, now.hints), now.status);
  const start = width - (pin ? cells(pin) : 0);
  const roomBeside = (line: Line) =>
    (pin ? start - GAP.length : width) - cells(line) - (line.length ? GAP.length : 0);
  const newline = now.newline ? hintLine(width, ["^J newline"], []) : [];
  const keys = cells(newline) <= roomBeside(needed) ? beside(needed, newline) : needed;
  const left = beside(now.waiting ? waitingLine(roomBeside(keys), now.waiting) : [], keys);
  if (!pin) return { line: left, palette: null };
  return {
    line: [
      ...left,
      seg(" ".repeat(start - cells(left))),
      ...pin.map((part) => (now.hovered ? { ...part, tint: "hover" as const } : part)),
    ],
    palette: { start, end: width },
  };
};

/** At the minimum review width the user can still see all choices and how to cancel. */
export const approvalLine = (width: number, decision: "once" | "session" | null): Line => {
  if (decision) {
    const session = width < 33 ? "Allow session?" : "Allow for this session?";
    return [
      seg(decision === "once" ? "Allow once?" : session, "warn", true),
      seg("  n cancel", "muted"),
    ];
  }
  const pad = width < 27 ? "  " : "   ";
  const allow = width < 42 ? "" : "allow ";
  return [
    seg("y ", "ok", true),
    seg(allow + "once" + pad),
    seg("Y ", "warn", true),
    seg(allow + (allow ? "for session" : "session") + pad),
    seg("d ", "err", true),
    seg("deny"),
  ];
};

/** The keys that work here and now. Only some terminals tell Shift+Enter from Enter. */
export const chatKeys = (now: { readonly shiftEnter: boolean; readonly targets: boolean }) => {
  const line = (keys: string, text: string) => keys.padEnd(12) + text;
  return [
    line("Enter", "Send or confirm"),
    ...(now.shiftEnter ? ["Shift+Enter New line"] : []),
    line("Ctrl+J", "New line"),
    line("Alt+Enter", "New line"),
    ...(now.targets ? [] : [line("Tab", "Indent. Switches when something waits")]),
    line("@", "Mention a file or directory"),
    line("y / Y / d", "Allow once, session / deny"),
    line("Ctrl+↑/↓", "Scroll one line"),
    line("↑", "Edit a Message that failed"),
    line("Shift+←/→", "Select draft text"),
    line("Ctrl+Z/Y", "Undo / redo"),
    line("Drag", "Select visible text"),
    ...chatHelpEntries().flatMap(({ keys, text }) =>
      keys === "Tab" && !now.targets
        ? []
        : [line(keys, text.slice(0, 1).toUpperCase() + text.slice(1))],
    ),
  ];
};
