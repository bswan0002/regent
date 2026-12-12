/**
 * An in-place visit, not an Attach. Fleet keeps following while this screen owns input.
 * History, the reading position and the draft each have a different lifetime.
 */
import { Box, useCursor, useInput, usePaste, useStdout, useWindowSize } from "ink";
import { createElement as h, useEffect, useMemo, useRef, useState } from "react";
import { conversationRows } from "../chat/conversation.ts";
import { useField, type Drafts } from "./chatDrafts.ts";
import { clickDraft, editDraft, editorView, pasteDraft } from "./chatEditor.ts";
import { chatKeys, chatTitle, hintLine, oneLine, ruleLine } from "./chatFrame.ts";
import { useHistory, useReadReceipts } from "./chatHistory.ts";
import { chatMarkdown } from "./chatMarkdown.ts";
import type { ChatSource, Submission } from "./chatSource.ts";
import { type Visit, useTarget } from "./chatTarget.ts";
import {
  type Anchor,
  anchorAt,
  type ChatLine,
  makeTimeline,
  type Point,
  selectText,
  topIndex,
} from "./chatTimeline.ts";
import type { FleetThread } from "./fleetModel.ts";
import type { InboxDetails, InboxRow } from "./inboxRows.ts";
import type { InboxSource } from "./inboxSource.ts";
import { type Line, seg, TextLine } from "./line.ts";
import { useMouse, type Motion } from "./mouse.ts";

interface ChatProps {
  readonly visit: Visit;
  readonly source: ChatSource;
  readonly drafts: Drafts;
  readonly thread: FleetThread | undefined;
  readonly inbox: InboxSource;
  readonly items: readonly InboxRow[];
  readonly details: InboxDetails;
  readonly connected: boolean;
  readonly close: () => void;
  readonly onError: (message: string) => void;
}

type Decision = "once" | "session" | "deny" | null;
interface Selection {
  readonly from: Point;
  readonly to: Point;
  readonly lines: readonly Line[];
  readonly width: number;
}

export const Chat = ({
  visit,
  source,
  drafts,
  thread,
  inbox,
  items,
  details,
  connected,
  close,
  onError,
}: ChatProps) => {
  const { columns, rows } = useWindowSize();
  const { stdout } = useStdout();
  const { setCursorPosition } = useCursor();
  const { id } = visit.thread;
  const current = thread ?? visit.thread;
  const name = oneLine(current.name);
  const history = useHistory(source, id);
  const { view } = history;
  const active = connected && !history.lost && !!view.recorded;
  const target = useTarget(visit, items, inbox, active);
  const { selected } = target;
  const approval = selected?.what === "approval";
  const field = JSON.stringify([id, selected?.key ?? null]);
  const { draft, status } = useField(drafts, field);
  const [decision, decide] = useState<Decision>(null);
  const [mouse, setMouse] = useState(true);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [selection, select] = useState<Selection | null>(null);
  const drag = useRef<"draft" | "history" | null>(null);
  const [keys, setKeys] = useState(false);
  const [notice, notify] = useState<string | null>(null);
  const [success, confirm] = useState<string | null>(null);
  const [ready] = useState(() => ({ active: true }));
  useEffect(() => {
    ready.active = true;
    const leave = source.lifecycle?.enter(visit.settings, visit.thread, (message) => {
      if (ready.active) notify(message);
      else onError(message);
    });
    return () => {
      ready.active = false;
      leave?.();
    };
  }, [visit, source, ready, onError]);

  const padding =
    columns > 100 ? Math.floor((columns - 96) / 2) : columns >= 50 ? 2 : columns >= 14 ? 1 : 0;
  const width = Math.max(1, columns - 2 * padding);
  const size = Math.max(1, width - 2);
  const maxRows = Math.max(1, Math.min(8, Math.floor(rows / 3)));
  const editor = editorView(draft, size, maxRows);
  const showEditor = !approval || decision === "deny";
  const editable = showEditor && status?.kind !== "busy";
  const title = chatTitle(current, visit.from, width, !connected || !!history.lost);
  const banner =
    history.lost ??
    (!connected
      ? "Fleet disconnected"
      : !thread
        ? "Thread no longer in Fleet"
        : thread.archivedAt
          ? "Archived · read only"
          : (notice ??
            history.error ??
            (view.until !== undefined
              ? "Earlier history · Ctrl L for latest"
              : history.loading
                ? "Loading older history…"
                : (view.native?.warning ??
                  (view.recorded?.previousSession
                    ? "Older sessions · Regent history only"
                    : view.live?.clipped
                      ? "Some live activity shortened"
                      : "")))));
  const linesAvailable = Math.max(1, rows - 4 - (showEditor ? editor.lines.length : 1));
  const [timeline] = useState(makeTimeline);
  const entries = useMemo(() => conversationRows(view), [view]);
  const threadLines = useMemo(
    () => timeline(entries, width, name, source.speaker === "human"),
    [entries, width, name, timeline, source.speaker],
  );
  const originId = visit.origin?.messageId;
  const quote =
    originId && !entries.some((entry) => entry.id === "reply:" + originId)
      ? details.messages.find((m) => m.id === originId && m.fromThreadId === id)
      : undefined;
  const lines = useMemo(() => {
    const add: ChatLine[] = [];
    const append = (key: string, label: string, text: string, plain: boolean) => {
      const base = { id: key, at: Number.MAX_SAFE_INTEGER };
      add.push(
        { ...base, line: [], offset: -2 },
        { ...base, line: [seg(label, "info", true)], offset: -1 },
      );
      for (const item of chatMarkdown(text, width, plain)) add.push({ ...base, ...item });
    };
    if (keys) append("keys", "Chat keys", chatKeys.join("\n"), true);
    else if (selected)
      append(
        selected.key,
        approval ? "Approval" + (target.tool ? " · " + oneLine(target.tool) : "") : "Question",
        target.body,
        true,
      );
    else if (quote && view.recorded && view.native)
      append("context:" + quote.id, "From Inbox · earlier Message", quote.body, true);
    if (!add.length && !threadLines.length)
      append(
        "empty",
        !view.recorded
          ? "Opening Chat…"
          : !view.native
            ? "Reading history…"
            : "No conversation recorded",
        "",
        true,
      );
    return add.length ? [...threadLines, ...add] : threadLines;
  }, [
    keys,
    selected,
    approval,
    target.body,
    target.tool,
    view.native,
    view.recorded,
    width,
    threadLines,
    quote,
  ]);
  const start = topIndex(lines, linesAvailable, anchor);
  const visible = lines.slice(start, start + linesAvailable);
  const [focused, focus] = useState(false);
  // An Inbox Message inside the loaded window may sit above the first screen.
  useEffect(() => {
    if (!originId || focused || !view.native) return;
    focus(true);
    const index = lines.findIndex((line) => line.id === "reply:" + originId && line.offset === -1);
    if (index >= 0 && index < start) setAnchor(anchorAt(lines, index));
  }, [originId, focused, view.native, lines, start]);
  useReadReceipts(
    source,
    !keys && !selection && active
      ? visible.flatMap((line) => (line.unread ? [line.unread] : []))
      : [],
    notify,
    history.acknowledge,
  );
  const lastPage = useRef(0);
  useEffect(() => {
    if (!history.more || history.loading || history.error || !view.native || history.lost) return;
    // Fill a tall viewport, skipping an empty native page. Do not loop over a huge
    // filtered transcript without a deliberate scroll.
    if (lines.length <= linesAvailable && lastPage.current < 3) {
      lastPage.current++;
      history.load();
    }
  });
  useEffect(() => {
    drag.current = null;
    select(null);
  }, [columns, rows]);
  history.reading.current = !!anchor;
  const end = Math.max(0, lines.length - linesAvailable);
  const latest = () => {
    setAnchor(null);
    select(null);
    history.latest();
  };
  const scroll = (by: number) => {
    select(null);
    if (by < 0 && start + by <= 4 && history.more) history.load();
    setAnchor((a) => {
      const at = Math.min(end, Math.max(0, topIndex(lines, linesAvailable, a) + by));
      return at === end && by > 0 ? null : anchorAt(lines, at);
    });
  };

  const send = (input: Submission) => {
    if (!active || !thread || thread.archivedAt || !target.ready || keys) {
      notify("Cannot send here. Check the connection and target.");
      return;
    }
    void drafts.submit(field, source, id, input).then((result) => {
      if (!result) return;
      if (!ready.active) {
        if (result.kind === "err") onError(result.text);
        return;
      }
      if (result.kind === "ok") {
        if (selected) {
          target.message();
          decide(null);
          confirm(result.text);
        }
        latest();
      }
    });
  };
  const submit = () => {
    const data = drafts.get(field).draft;
    if (approval) {
      if (!decision || !selected.approvalId) return;
      send({
        kind: "approval",
        approvalId: selected.approvalId,
        choice:
          decision === "deny"
            ? { decision: "deny", ...(data.text.trim() ? { reason: data.text } : {}) }
            : { decision: "allow", scope: decision },
      });
    } else if (data.text.trim()) {
      if (selected) {
        if (selected.questionId)
          send({ kind: "question", questionId: selected.questionId, answer: data.text });
      } else send({ kind: "message", body: data.text });
    }
  };

  const content = visible.map((item) => item.line);
  const highlight =
    selection && selection.width === width
      ? selectText(selection.lines, selection.from, selection.to)
      : null;
  const copy = () => {
    const text =
      highlight?.text ??
      draft.text.slice(Math.min(draft.cursor, draft.anchor), Math.max(draft.cursor, draft.anchor));
    if (!text) return notify("Drag to select text first.");
    const encoded = Buffer.from(text).toString("base64");
    if (encoded.length > 100000)
      return notify("Selection too long. Ctrl T for terminal selection.");
    // Only this explicit user gesture may write the terminal clipboard.
    stdout.write("\x1b]52;c;" + encoded + "\x07");
    notify("Sent selection to terminal clipboard");
    select(null);
  };
  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.escape) return close();
    const ctrl = (char: string) => key.ctrl && input === char;
    if (ctrl("g")) return copy();
    select(null);
    notify(null);
    confirm(null);
    if (ctrl("o")) {
      setKeys((value) => !value);
      latest();
      return;
    }
    if (ctrl("r")) {
      history.reconnect();
      target.refresh();
      return;
    }
    if (ctrl("t")) {
      setMouse((value) => !value);
      return;
    }
    if (ctrl("l") || (key.end && (anchor || view.until !== undefined))) return latest();
    if (key.pageUp || key.pageDown)
      return scroll((key.pageUp ? -1 : 1) * Math.max(1, linesAvailable - 2));
    if ((key.ctrl || key.meta) && (key.upArrow || key.downArrow))
      return scroll(key.upArrow ? -1 : 1);
    if (keys) return;
    if (key.tab && (selected || target.pending.length)) {
      if (status?.kind === "busy") return;
      target.cycle();
      decide(null);
      latest();
      return;
    }
    if (key.return && !key.meta && !key.shift && key.eventType !== "repeat") return submit();
    if (approval && decision !== "deny") {
      if (target.ready && status?.kind !== "busy" && !key.ctrl && !key.meta) {
        if (input === "y") decide("once");
        if (input === "Y") decide("session");
        if (input === "d") decide("deny");
        if (input === "n") decide(null);
      }
      return;
    }
    if (editable) drafts.edit(field, (d) => editDraft(d, input, key, size, maxRows));
  });
  usePaste((text) => {
    if (editable && !keys) drafts.edit(field, (d) => pasteDraft(d, text));
  });

  const editorStart = 3 + linesAvailable;
  const point = ({ column, row }: Motion): Point => ({
    col: Math.max(0, column - padding - 1),
    row: Math.max(0, Math.min(content.length - 1, row - 3)),
  });
  const moveCaret = ({ column, row }: Motion, extend: boolean) =>
    drafts.edit(field, (d) =>
      clickDraft(
        d,
        size,
        maxRows,
        Math.max(0, column - padding - 3),
        Math.max(0, row - 1 - editorStart),
        extend,
      ),
    );
  const dragTo = (pos: Motion) => {
    if (drag.current === "draft") moveCaret(pos, true);
    else if (drag.current === "history")
      select((previous) => (previous ? { ...previous, to: point(pos) } : null));
  };
  useMouse({
    active: mouse,
    viewport: { columns, rows },
    onWheel: (direction) => scroll(3 * direction),
    onClick: (pos) => {
      if (pos.button !== "left") return;
      drag.current = null;
      select(null);
      if (pos.row === 1 && pos.column <= title.back + padding) return close();
      if (pos.row >= 3 && pos.row < 3 + content.length) {
        const from = point(pos);
        drag.current = "history";
        select({ from, to: from, lines: content, width });
      } else if (
        pos.row > editorStart &&
        pos.row <= editorStart + editor.lines.length &&
        editable &&
        !keys
      ) {
        drag.current = "draft";
        moveCaret(pos, false);
      }
    },
    onDrag: dragTo,
    onRelease: (pos) => {
      dragTo(pos);
      drag.current = null;
    },
  });

  const keyHints = keys
    ? ["^O close keys", "PgUp/Dn scroll", "Esc back"]
    : !mouse
      ? ["^T resume mouse", "Esc back"]
      : highlight || draft.anchor !== draft.cursor
        ? ["^G copy", "^T terminal select", "Esc back"]
        : approval && !decision
          ? ["Tab switch", "Esc back", "PgUp review"]
          : [
              approval ? "↵ confirm" : selected ? "↵ answer" : "↵ send",
              "Esc back",
              ...(anchor ? ["^L latest"] : []),
              ...(selected || target.pending.length ? ["Tab switch"] : []),
              ...(showEditor ? ["^J newline"] : []),
              "^O keys",
              "PgUp history",
            ];
  const context = keys
    ? "Shortcuts"
    : target.stale
      ? "Closed · Tab to switch"
      : approval
        ? decision === "deny"
          ? "Deny · optional reason"
          : target.tool
            ? "Review " + oneLine(target.tool)
            : "Review call"
        : selected
          ? "Answer question"
          : target.pending.length
            ? "Message · Tab for " + target.pending[0]!.what
            : source.speaker === "human"
              ? "Message"
              : source.speaker === "agent"
                ? "Message as agent"
                : "Message as unidentified agent";
  const hint = draft.warning ?? success ?? status?.text;
  const activity = anchor ? " · ↓ " + Math.max(0, end - start) + " lines" : "";
  const label =
    status?.kind === "err" && hint
      ? oneLine(hint)
      : context + activity + (hint ? " · " + oneLine(hint) : "");
  const inputLines: Line[] = showEditor
    ? editor.lines.map((line, index) => [
        seg(
          index === 0
            ? editor.above
              ? "↑ "
              : "› "
            : editor.below && index === editor.lines.length - 1
              ? "↓ "
              : "  ",
          "info",
          true,
        ),
        ...line,
        ...(draft.text === "" && !keys
          ? [seg(approval ? "Reason…" : selected ? "Your answer…" : "Write a message…", "muted")]
          : []),
      ])
    : [
        decision
          ? [
              seg(decision === "once" ? "Allow once?" : "Allow for this session?", "warn", true),
              seg("  n cancel", "muted"),
            ]
          : [
              seg("y ", "ok", true),
              seg("once   "),
              seg("Y ", "warn", true),
              seg("session   "),
              seg("d ", "err", true),
              seg("deny"),
            ],
      ];
  const body = [...(highlight?.lines ?? content)];
  while (body.length < linesAvailable) body.push([]);
  const frame: Line[] = [
    title.line,
    ruleLine(width, banner, banner && !history.loading ? "warn" : "muted"),
    ...body,
    ruleLine(
      width,
      label,
      status?.kind === "err" || draft.warning
        ? "err"
        : success || status?.kind === "ok"
          ? "ok"
          : "muted",
    ),
    ...inputLines,
    hintLine(width, keyHints),
  ];
  const tiny = rows < 6 || columns < 8;
  setCursorPosition(
    !tiny && editable && !keys && !highlight
      ? { x: padding + 2 + editor.cursorColumn, y: editorStart + editor.cursorRow }
      : undefined,
  );
  const shown = tiny ? [[seg("Esc back", "muted")]] : frame;
  return h(
    Box,
    { flexDirection: "column", height: rows, width: columns, overflow: "hidden" },
    ...shown.map((line, i) =>
      h(TextLine, {
        key: i,
        width: columns,
        line: [seg(" ".repeat(padding)), ...line, seg(line.length === 0 ? " " : "")],
      }),
    ),
  );
};
