/** Narrow first. Keep the destination and the current reply action visible at every width. */
import { NO_PROJECT } from "../threads/vocabulary.ts";
import type { FleetThread } from "./fleetModel.ts";
import { safeChatText } from "./chatMarkdown.ts";
import { cells, clipLine, clipMiddle, flat, type Line, type Seg, seg } from "./line.ts";
import type { Role } from "./theme.ts";

export const oneLine = (value: string) => flat(safeChatText(value));

const joined = (left: Line, right: Line, width: number): Line => {
  const room = width - cells(right) - cells(left);
  return room < 1
    ? clipLine(left, width, { ellipsis: true })
    : [...left, seg(" ".repeat(room)), ...right];
};

export const chatTitle = (thread: FleetThread, from: string, width: number, offline: boolean) => {
  const back = width < 24 ? "‹" : "‹ " + from;
  const prefix = back + "  ";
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
    back: cells(back),
    line: joined(
      [
        seg(prefix, "muted"),
        seg(context, "muted"),
        seg(clipMiddle(name, available - cells(context)), "text", true),
      ],
      right,
      width,
    ),
  };
};

export const ruleLine = (width: number, text: string, role: Role = "muted"): Line => {
  if (!text) return [seg("─".repeat(width), "faint")];
  const clipped = clipLine([seg(oneLine(text), role)], width, { ellipsis: true });
  const fill = width - cells(clipped) - 1;
  return fill > 0 ? [...clipped, seg(" " + "─".repeat(fill), "faint")] : clipped;
};

export const hintLine = (width: number, labels: readonly string[]) => {
  const line: Seg[] = [];
  for (const label of labels) {
    const [key, ...words] = label.split(" ");
    const more = [
      seg(key!, "muted", true),
      seg(words.length ? " " + words.join(" ") : "", "muted"),
    ];
    const pad = line.length ? "  " : "";
    if (line.length && cells(line) + pad.length + cells(more) > width) continue;
    line.push(seg(pad), ...more);
  }
  return clipLine(line, width);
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

export const chatKeys = [
  "Enter     Send or confirm",
  "Ctrl+J    New line",
  "Alt+Enter New line",
  "Tab       Next question or approval",
  "y / Y / d Allow once, session / deny",
  "PgUp/Dn   Scroll history",
  "Ctrl+↑/↓  Scroll one line",
  "Ctrl+L    Follow latest",
  "Ctrl+R    Reconnect",
  "Shift+←/→ Select draft text",
  "Ctrl+Z/Y  Undo / redo",
  "Drag      Select visible text",
  "Ctrl+G    Copy via OSC 52",
  "Ctrl+T    Toggle mouse",
  "Esc       Back one level",
  "Ctrl+O    Close keys",
];
