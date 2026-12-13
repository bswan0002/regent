/**
 * Fleet keeps following while this screen owns input.
 * History, the reading position and the draft each have a different lifetime.
 */
import {
  Box,
  Text,
  useIsScreenReaderEnabled,
  useCursor,
  type Key,
  useStdout,
  useWindowSize,
} from "ink";
import {
  createElement as h,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { conversationRows } from "../chat/conversation.ts";
import { deliberatePress } from "./bindings.ts";
import { useDecision } from "./chatDecision.ts";
import { useField, type Drafts } from "./chatDrafts.ts";
import { clickDraft, editDraft, editorView, pasteDraft } from "./chatEditor.ts";
import { approvalLine, chatKeys, chatTitle, hintLine, oneLine, ruleLine } from "./chatFrame.ts";
import { useHistory, useReceipts } from "./chatHistory.ts";
import { approvalCard, cardContinues, operationEnd, showsOperation } from "./chatApproval.ts";
import { chatMarkdown, showsText, type TextMode } from "./chatMarkdown.ts";
import type { ChatSource, Submission } from "./chatSource.ts";
import { chatField, chatFits, type Visit, useTarget } from "./chatTarget.ts";
import {
  type Anchor,
  anchorAt,
  type ChatLine,
  makeTimeline,
  type Point,
  selectText,
  topIndex,
} from "./chatTimeline.ts";
import { type FleetThread, isNew } from "./fleetModel.ts";
import type { InboxDetails, InboxRow } from "./inboxRows.ts";
import type { InboxSource } from "./inboxSource.ts";
import { useInputState } from "./inputState.ts";
import { type Line, seg, formattedLine, clipLine } from "./line.ts";
import { currentViewport, type MouseHandlers, useTerminalSelection, type Motion } from "./mouse.ts";

/** The mounted view receives input as soon as Ink commits its first frame. */
export interface ChatControls {
  readonly onInput: (input: string, key: Key) => void;
  readonly onPaste: (text: string) => void;
  readonly mouse: MouseHandlers | null;
}

interface ChatProps {
  readonly controls: RefObject<ChatControls | null>;
  readonly visit: Visit;
  /** Whether text arrived for an approval before Chat could take it. */
  readonly typedAhead: () => boolean;
  readonly source: ChatSource;
  readonly drafts: Drafts;
  readonly thread: FleetThread | undefined;
  readonly inbox: InboxSource;
  readonly items: readonly InboxRow[];
  readonly details: InboxDetails;
  readonly connected: boolean;
  readonly reconnect: () => void;
  readonly close: () => void;
  readonly onError: (message: string) => void;
}

interface Selection {
  readonly from: Point;
  readonly to: Point;
  readonly start: Anchor;
  readonly session: string | undefined;
}

const blank: Line = [];

/** How long text stays on screen before it counts as read: a frame, not a pass of the wheel. */
const RECEIPT_MS = 100;

export const Chat = ({
  controls,
  visit,
  typedAhead,
  source,
  drafts,
  thread,
  inbox,
  items,
  details,
  connected,
  reconnect,
  close,
  onError,
}: ChatProps) => {
  const { columns, rows } = useWindowSize();
  const { stdout } = useStdout();
  const plain = useIsScreenReaderEnabled();
  const { setCursorPosition } = useCursor();
  const { id } = visit.thread;
  const current = thread ?? visit.thread;
  const name = oneLine(current.name);
  const history = useHistory(source, current);
  const { view } = history;
  // The draft and the command connection are ready before a cold history socket.
  // Never drop a deliberate send just because the first page has not arrived yet.
  const active = connected && !history.lost;
  const target = useTarget(visit, items, inbox, active, drafts);
  const { selected, question, approval: card } = target;
  const approval = selected?.what === "approval";
  const tiny = !chatFits(columns, rows, selected);
  const field = chatField(id, selected);
  const { draft, status } = useField(drafts, field);
  const permission = useDecision(
    active && !tiny && target.ready ? (selected?.approvalId ?? null) : null,
  );
  const { decision, decide } = permission;
  const [mouse, setMouse] = useState(true);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [selection, select] = useState<Selection | null>(null);
  const drag = useRef<"draft" | Point | null>(null);
  const [keys, setKeys, showingKeys] = useInputState(false);
  const [keysTop, setKeysTop] = useState(0);
  const closed = useRef(false);
  const leaveChat = () => {
    if (closed.current) return;
    closed.current = true;
    close();
  };
  const [notice, notify] = useState<string | null>(
    visit.settings ? null : "Invalid config.toml · using defaults",
  );
  const unreadFailed = useCallback(() => notify("Could not mark the visible Messages read."), []);
  const [success, confirm] = useState<string | null>(null);
  const [ready] = useState(() => ({ active: true }));
  useEffect(() => {
    ready.active = true;
    const leave =
      visit.settings &&
      source.lifecycle?.enter(visit.settings, visit.thread, (message) => {
        if (ready.active) notify(message);
        else onError(message);
      });
    return () => {
      ready.active = false;
      leave?.();
    };
  }, [visit, source, ready, onError]);

  const padding = columns >= 50 ? 2 : columns >= 14 ? 1 : 0;
  const width = Math.max(1, columns - 2 * padding);
  const size = Math.max(1, width - 2);
  const maxRows = Math.max(1, Math.min(8, Math.floor(rows / 3)));
  const editor = editorView(draft, size, maxRows);
  const unsentReason = approval && target.stale && draft.text !== "";
  const showEditor = !approval || decision === "deny" || unsentReason;
  const editable = showEditor && !unsentReason && status?.kind !== "busy";
  const title = chatTitle(current, visit.from, width, !connected || !!history.lost);
  const banner =
    history.lost ??
    (!connected
      ? "Fleet disconnected · Ctrl R to retry"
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
  const inputHeight = showEditor ? editor.lines.length : target.ready ? 1 : 0;
  const linesAvailable = Math.max(1, rows - (keys ? 3 : 4 + inputHeight));
  const [timeline] = useState(makeTimeline);
  const entries = useMemo(() => conversationRows(view), [view]);
  const threadLines = useMemo(
    () => timeline(entries, width, name, source.speaker === "human"),
    [entries, width, name, timeline, source.speaker],
  );
  const originId = visit.origin?.messageId;
  // Keep an older Inbox Message in sight after its receipt removes the Inbox
  // row. Put it before the window so that it can never obscure a new reply.
  const origin = originId
    ? details.messages.find((m) => m.id === originId && m.fromThreadId === id)
    : undefined;
  const [contextMessage, remember] = useState(origin);
  useEffect(() => {
    if (origin && !contextMessage) remember(origin);
  }, [origin, contextMessage]);
  const quote =
    contextMessage && !entries.some((entry) => entry.id === "reply:" + originId)
      ? contextMessage
      : undefined;
  // `target` is new on every render; its text is not.
  const { key: questionKey, place: questionPlace = "", body: questionBody = "" } = question ?? {};
  const { key: cardKey, place: cardPlace = "", call: cardCall = "" } = card ?? {};
  const { nextIsApproval } = target;
  const lines = useMemo(() => {
    const add: ChatLine[] = [];
    const append = (key: string, label: string, text: string, mode: TextMode, unread?: string) => {
      const base = { id: key, at: Number.MAX_SAFE_INTEGER };
      add.push(
        { ...base, line: [], offset: -2 },
        { ...base, line: [seg(label, "info", true)], offset: -1 },
      );
      for (const item of chatMarkdown(text, width, mode))
        add.push({ ...base, ...item, ...(unread ? { unread } : {}) });
    };
    if (keys) {
      // The shortcuts have their own viewport. The reply target, reading
      // anchor and draft stay where they were before opening it.
      return chatMarkdown(chatKeys.join("\n"), width, "prompt").map((row): ChatLine => ({
        ...row,
        id: "keys",
        at: 0,
      }));
    }
    const quoted = !selected && quote && view.recorded && view.native;
    if (quoted) {
      const text =
        quote.body.length > 32768 ? quote.body.slice(0, 32768) + "\n[… truncated]" : quote.body;
      append(
        "reply:" + quote.id,
        "From Inbox · earlier Message",
        text,
        "markdown",
        quote.readAt === null ? quote.id : undefined,
      );
      add.push({ id: "gap", at: 0, offset: 0, line: ruleLine(width, "Recent history") });
    }
    const above = quoted ? add.splice(0) : [];
    // What the composer answers comes last, right above it.
    if (cardKey)
      add.push(
        ...approvalCard({
          id: cardKey,
          width,
          place: cardPlace,
          call: cardCall,
          deciding: approval,
          stale: approval && target.stale,
          footer: nextIsApproval ? "Tab to review and decide" : "Waits for your decision",
        }),
      );
    if (questionKey)
      append(
        questionKey,
        "Question" + (!approval && target.stale ? " · no longer open" : questionPlace),
        questionBody,
        "markdown",
      );
    if (!above.length && !add.length && !threadLines.length)
      append(
        "empty",
        !view.recorded
          ? "Opening Chat…"
          : !view.native
            ? "Reading history…"
            : "No conversation recorded",
        "",
        "markdown",
      );
    return [...above, ...threadLines, ...add];
  }, [
    keys,
    selected,
    approval,
    target.stale,
    nextIsApproval,
    cardKey,
    cardPlace,
    cardCall,
    questionKey,
    questionPlace,
    questionBody,
    view.native,
    view.recorded,
    width,
    threadLines,
    quote,
  ]);
  const session = view.recorded?.session;
  const end = Math.max(0, lines.length - linesAvailable);
  const start = keys
    ? Math.min(keysTop, end)
    : topIndex(
        lines,
        linesAvailable,
        selection?.session === session ? (selection?.start ?? anchor) : anchor,
      );
  const visible = lines.slice(start, start + linesAvailable);
  const [focused, focus] = useState(false);
  // An Inbox Message inside the loaded window may sit above the first screen.
  useEffect(() => {
    if (keys || !originId || focused || !view.native || tiny) return;
    const index = lines.findIndex((line) => line.id === "reply:" + originId && line.offset === -1);
    if (index < 0) return;
    focus(true);
    if (index < start) setAnchor(anchorAt(lines, index));
  }, [originId, focused, view.native, lines, start, tiny, keys]);
  const legible = !tiny && !keys && active ? visible.filter(showsText) : [];
  useReceipts(
    source.read,
    legible.flatMap(({ unread }) => (unread ? [unread] : [])),
    RECEIPT_MS,
    history.acknowledge,
    unreadFailed,
  );
  // Reading a Question or an approval never answers it. As in the Inbox, it stays until resolved.
  useReceipts(
    inbox.see,
    items.flatMap(({ key, item }) =>
      item &&
      isNew(item) &&
      legible.some((line) =>
        key === cardKey
          ? showsOperation(line, key, cardCall)
          : key === questionKey && question?.loaded && line.id === key && line.offset >= 0,
      )
        ? [item.id]
        : [],
    ),
    RECEIPT_MS,
  );
  const lastPage = useRef(0);
  useEffect(() => {
    if (keys || !history.more || history.loading || history.error || !view.native || history.lost)
      return;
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
  }, [columns, rows, session, selected, target.stale, linesAvailable]);
  history.reading.current = !!anchor || !!selection;
  const latest = () => {
    focus(true);
    setAnchor(null);
    select(null);
    history.latest();
  };
  const scroll = (by: number) => {
    drag.current = null;
    select(null);
    if (keys) return setKeysTop((top) => Math.max(0, Math.min(end, Math.min(top, end) + by)));
    focus(true);
    if (by < 0 && start + by <= 4 && history.more) history.load();
    setAnchor((a) => {
      const at = Math.min(end, Math.max(0, topIndex(lines, linesAvailable, a) + by));
      return at === end && by > 0 ? null : anchorAt(lines, at);
    });
  };

  // Allow only what is on screen: the end of the operation and the directory after it. A
  // directory taller than the pane starts under the operation's last row.
  const callEnd = approval ? operationEnd(lines, selected.key, cardCall) : -1;
  const callVisible =
    callEnd >= start && (start === callEnd || start + linesAvailable >= lines.length);
  const showCall = () => {
    decide(null);
    latest();
    if (callEnd >= 0 && callEnd < end) setAnchor(anchorAt(lines, callEnd));
    notify("Back at the call. Choose again.");
  };
  // Someone typing a sentence over the choices may pause on a "y". Only Enter ends it.
  const sentence = useRef(typedAhead() ? (visit.initial?.key ?? null) : null);
  const isChoice = (input: string) => input === "y" || input === "Y" || input === "d";
  const tab = "Tab " + (target.next === "message" ? "to write a message" : "for " + target.next);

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
          target.resolved(selected);
          decide(null);
        }
        // A waiting Question can take the composer, and this field's status with it.
        if (selected || question || card) confirm(result.text);
        latest();
      }
    });
  };
  const submit = () => {
    const data = drafts.get(field).draft;
    if (showEditor && data.warning) return notify("Edit before sending · paste skipped");
    if (approval) {
      if (!target.ready) return notify("Cannot send here. Check the connection and target.");
      if (!decision || !selected.approvalId || !permission.confirmed()) return;
      if (decision !== "deny" && !callVisible) return showCall();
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
    selection &&
    selection.session === session &&
    lines[start]?.id === selection.start.id &&
    lines[start]?.offset === selection.start.offset
      ? selectText(visible, selection.from, selection.to)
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
  const textInput = (text: string) => {
    if (
      closed.current ||
      tiny ||
      showingKeys.current ||
      !text ||
      !currentViewport(stdout, columns, rows)
    )
      return;
    const next = target.current();
    if (next?.what === "approval" && !permission.denying()) {
      decide(null);
      if (isChoice(text)) return notify("Choose y, Y or d · " + tab);
      sentence.current = next.key;
      return notify("Enter, then y, Y or d · " + tab);
    }
    drag.current = null;
    select(null);
    drafts.edit(chatField(id, next), (d) => pasteDraft(d, text));
  };
  const onInput = (input: string, key: Key) => {
    if (closed.current) return;
    if (key.escape) {
      if (!keys && !showingKeys.current) {
        if (!permission.chosen()) return leaveChat();
        notify(null);
        return decide(null);
      }
      drag.current = null;
      select(null);
      return setKeys(false);
    }
    if (tiny || !currentViewport(stdout, columns, rows)) return;
    drag.current = null;
    const ctrl = (char: string) => key.ctrl && input === char;
    if (ctrl("g") && (!keys || highlight)) return copy();
    select(null);
    notify(null);
    confirm(null);
    if (ctrl("o")) {
      decide(null);
      setKeysTop(0);
      setKeys(!showingKeys.current);
      return;
    }
    if (ctrl("r")) {
      decide(null);
      if (!connected) reconnect();
      history.reconnect();
      target.refresh();
      return;
    }
    if (ctrl("t")) {
      setMouse((value) => !value);
      return;
    }
    if (keys !== showingKeys.current) return;
    if (key.pageUp || key.pageDown)
      return scroll((key.pageUp ? -1 : 1) * Math.max(1, linesAvailable - 2));
    if ((keys || key.ctrl || key.meta) && (key.upArrow || key.downArrow))
      return scroll(key.upArrow ? -1 : 1);
    if (keys) return;
    if (ctrl("l") || (key.end && (anchor || view.until !== undefined))) return latest();
    if (key.tab && (target.current() || target.pending.length)) {
      if (status?.kind === "busy") return;
      sentence.current = null;
      target.cycle();
      decide(null);
      latest();
      return;
    }
    // A withdrawal can invalidate a pending confirmation in the same
    // frame. Refuse the closed target even while that choice is clearing.
    if (target.stale && key.return && !key.shift && deliberatePress(key)) {
      return notify("Cannot send here.");
    }
    if (selected !== target.current() || !permission.current()) {
      if (!key.ctrl && !key.meta && !key.super && !key.hyper && !key.return) textInput(input);
      return;
    }
    if (key.return && approval && decision !== "deny" && sentence.current === selected.key) {
      sentence.current = null;
      return notify("Nothing sent. Choose y, Y or d · " + tab);
    }
    if (key.return && !key.shift && deliberatePress(key)) {
      // Keyboard and mouse use separate Ink/Node listeners. Let both process
      // this chunk so Back can invalidate an Enter regardless of listener order.
      const initial = drafts.get(field);
      queueMicrotask(() => {
        if (
          closed.current ||
          selected !== target.current() ||
          showingKeys.current ||
          !permission.current() ||
          drafts.get(field) !== initial
        )
          return;
        if (!currentViewport(stdout, columns, rows)) return;
        submit();
      });
      return;
    }
    if (approval && decision !== "deny") {
      if (!input || target.stale || !deliberatePress(key)) return;
      // A sentence can start before the call has loaded.
      if (sentence.current === selected.key || !(isChoice(input) || input === "n")) {
        sentence.current = selected.key;
        decide(null);
        notify("Enter, then y, Y or d · " + tab);
      } else if (target.ready && status?.kind !== "busy") {
        if (input === "d") decide("deny");
        else if (input === "n") decide(null);
        else if (!callVisible) showCall();
        else decide(input === "y" ? "once" : "session");
      }
      return;
    }
    if (editable) drafts.edit(field, (d) => editDraft(d, input, key, size, maxRows));
  };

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
    else if (drag.current) {
      const from = drag.current;
      const to = point(pos);
      const first = anchorAt(lines, start);
      select(
        first && (from.col !== to.col || from.row !== to.row)
          ? { from, to, start: first, session }
          : null,
      );
    }
  };
  const pointer: MouseHandlers = {
    viewport: { columns, rows },
    onWheel: (direction) => scroll(3 * direction),
    onClick: (pos) => {
      if (closed.current || pos.button !== "left") return;
      drag.current = null;
      select(null);
      if (pos.row === 1 && pos.column <= title.back + padding) return leaveChat();
      if (pos.row >= 3 && pos.row < 3 + content.length) {
        drag.current = point(pos);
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
  };
  useTerminalSelection(!mouse || tiny);
  useImperativeHandle(controls, () => ({
    onInput,
    onPaste: textInput,
    mouse: mouse && !tiny ? pointer : null,
  }));

  const moreAbove = selected && lines[start]?.id === selected.key && cardContinues(lines[start]!);
  const keyHints = keys
    ? ["Esc close", "↑↓ scroll"]
    : !mouse
      ? ["^T resume mouse", "Esc back"]
      : highlight || draft.anchor !== draft.cursor
        ? ["^G copy", "^T terminal select", "Esc back"]
        : !target.ready
          ? [tab, "Esc back", "^O keys"]
          : approval && !decision
            ? [...(moreAbove ? ["PgUp review"] : []), tab, "Esc back", "^O keys"]
            : [
                approval
                  ? decision === "deny"
                    ? "↵ deny"
                    : "↵ confirm"
                  : selected
                    ? "↵ answer"
                    : "↵ send",
                ...(approval && moreAbove ? ["PgUp review"] : []),
                approval ? "Esc cancel" : selected && width < 36 ? "Esc" : "Esc back",
                ...(anchor ? ["^L latest"] : []),
                ...(!approval && (selected || target.pending.length) ? ["Tab next"] : []),
                "^O keys",
                ...(showEditor ? ["^J newline"] : []),
                ...(approval && moreAbove ? [] : ["PgUp history"]),
              ];
  // Scrolled back, the composer still says which Question it is about.
  const excerpt =
    questionKey && !visible.some((line) => line.id === questionKey)
      ? " · " +
        oneLine(
          lines
            .filter((row) => row.id === questionKey && row.offset >= 0)
            .map((row) => row.line.map((part) => part.text).join(""))
            .join(" "),
        )
      : "";
  const call = typeof cardCall === "string" ? "this call" : cardCall.tool;
  const context = target.stale
    ? showEditor && draft.text
      ? approval
        ? "Unsent reason"
        : "Unsent answer"
      : ""
    : approval
      ? decision === "deny"
        ? "Deny " + call + " · optional reason"
        : "Allow " + call + "?"
      : selected
        ? "Answer question · Tab for " + target.next + excerpt
        : target.pending.length
          ? "Message · Tab for " + target.next + excerpt
          : source.speaker === "human"
            ? "Message"
            : source.speaker === "agent"
              ? "Message as agent"
              : "Message as unidentified agent";
  const restoredDraft = !!success && !selected && draft.text !== "" && !status;
  const hint = draft.warning ?? (status?.kind === "err" ? status.text : (success ?? status?.text));
  const activity = anchor ? " · ↓ " + Math.max(0, end - start) + " lines" : "";
  const label =
    restoredDraft && !draft.warning
      ? "Message draft · unsent"
      : (status?.kind === "err" || draft.warning || success) && hint
        ? oneLine(hint) + (success && (question || card) ? " · " + context : "")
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
    : target.ready
      ? [approvalLine(width, decision)]
      : [];
  const body = [...(highlight?.lines ?? content)];
  while (body.length < linesAvailable) body.push(blank);
  const frame: Line[] = keys
    ? [
        title.line,
        ruleLine(
          width,
          "Chat keys" + (end ? ` · ${start + 1}–${start + visible.length} / ${lines.length}` : ""),
          "info",
        ),
        ...body,
        hintLine(width, keyHints),
      ]
    : [
        title.line,
        ruleLine(width, banner, banner && !history.loading ? "warn" : "muted"),
        ...body,
        ruleLine(
          width,
          label,
          status?.kind === "err" || draft.warning
            ? "err"
            : restoredDraft
              ? "info"
              : success || status?.kind === "ok"
                ? "ok"
                : "muted",
        ),
        ...inputLines,
        hintLine(width, keyHints),
      ];
  setCursorPosition(
    !tiny && editable && !keys && !highlight
      ? { x: padding + 2 + editor.cursorColumn, y: editorStart + editor.cursorRow }
      : undefined,
  );
  const screen = tiny ? [[seg(columns >= 18 ? "Resize · Esc back" : "Esc back", "muted")]] : frame;
  return h(
    Box,
    { flexDirection: "column", height: rows, width: columns, overflow: "hidden" },
    h(
      Text,
      { wrap: "truncate-end" },
      screen
        .map(
          (line) =>
            " ".repeat(tiny ? 0 : padding) +
            (formattedLine(clipLine(line, tiny ? columns : width), plain) || " "),
        )
        .join("\n"),
    ),
  );
};
