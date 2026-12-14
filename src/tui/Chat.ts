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
  useContext,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { conversationRows } from "../chat/conversation.ts";
import {
  type ChatActions,
  type ChatState,
  deliberatePress,
  type KeyName,
  keyOf,
  type PaletteCommand,
} from "./bindings.ts";
import { isWorking, waitingFor, WorkingLine } from "./chatActivity.ts";
import { useDecision } from "./chatDecision.ts";
import { type Drafts, isFailed, useField, useOutgoing } from "./chatDrafts.ts";
import { clickDraft, editDraft, editorView, pasteDraft } from "./chatEditor.ts";
import {
  approvalLine,
  type Behind,
  chatKeys,
  chatTitle,
  composerRule,
  type KeyHint,
  keyLine,
  oneLine,
  ruleLine,
} from "./chatFrame.ts";
import { useHistory, useReceipts } from "./chatHistory.ts";
import { usePicker } from "./chatPicker.ts";
import { useSlash } from "./chatSlash.ts";
import { approvalCard, cardContinues, operationEnd, showsOperation } from "./chatApproval.ts";
import { chatMarkdown, showsText, type TextMode } from "./chatMarkdown.ts";
import type { ChatSource, Submission } from "./chatSource.ts";
import { chatField, chatFits, type Visit, useTarget } from "./chatTarget.ts";
import {
  type Anchor,
  anchorAt,
  type ChatLine,
  isBlank,
  makeTimeline,
  type Point,
  selectText,
  type TimelineRow,
  topIndex,
} from "./chatTimeline.ts";
import { type FleetThread, isNew } from "./fleetModel.ts";
import type { InboxDetails, InboxRow } from "./inboxRows.ts";
import type { InboxSource } from "./inboxSource.ts";
import type { Status } from "./statusLine.ts";
import { breakingWords, cells, type Line, seg, formattedLine, clipLine, wrapLine } from "./line.ts";
import { currentViewport, type MouseHandlers, useTerminalSelection, type Motion } from "./mouse.ts";
import { ThemeContext } from "./theme.ts";

/** The mounted view receives input as soon as Ink commits its first frame. */
export interface ChatControls {
  readonly onInput: (input: string, key: Key) => void;
  readonly onPaste: (text: string) => void;
  readonly mouse: MouseHandlers | null;
  readonly actions: ChatActions;
  readonly state: ChatState;
  /** A choice on an approval waits for Enter. */
  readonly confirming: () => boolean;
}

interface ChatProps {
  readonly controls: RefObject<ChatControls | null>;
  readonly visit: Visit;
  /** Whether text arrived for an approval before Chat could take it. */
  readonly typedAhead: () => boolean;
  readonly now: () => number;
  readonly source: ChatSource;
  readonly drafts: Drafts;
  readonly thread: FleetThread | undefined;
  readonly inbox: InboxSource;
  readonly items: readonly InboxRow[];
  readonly details: InboxDetails;
  readonly connected: boolean;
  readonly reconnect: () => void;
  readonly close: () => void;
  /** Runs the binding of a key here (`bindings.ts`), if one applies. */
  readonly runKey: (key: KeyName) => boolean;
  /** The commands that apply here now, as the palette lists them, and how to run one. */
  readonly commands: () => readonly PaletteCommand[];
  readonly runCommand: (command: PaletteCommand) => void;
  /** Opens the palette. */
  readonly openPalette: () => void;
  /** The palette is over Chat and takes every event. */
  readonly covered: boolean;
  /** Whether to show the reminders of keys that the screen can do without. */
  readonly reminders: boolean;
  /** Chat's keys are shown in place of the conversation. */
  readonly keys: boolean;
  /** `keys`, as the latest key left it. */
  readonly keysNow: () => boolean;
  /** The app's status, which Chat has no line of its own for. */
  readonly status: Status | null;
  readonly onError: (message: string) => void;
}

/** Where a drag began, with its rows counted from `start`, the conversation's top line then. */
interface Press {
  readonly from: Point;
  readonly start: Anchor;
  readonly session: string | undefined;
  /** The conversation's rows then. Work can take some since, or give them back. */
  readonly height: number;
}

interface Selection extends Press {
  readonly to: Point;
}

const blank: Line = [];

/** What the last row holds beside an error: the palette's hint and what Enter does. */
const KEYS_ROOM = 30;

/** How long text stays on screen before it counts as read: a frame, not a pass of the wheel. */
const RECEIPT_MS = 100;

export const Chat = ({
  controls,
  visit,
  typedAhead,
  now,
  source,
  drafts,
  thread,
  inbox,
  items,
  details,
  connected,
  reconnect,
  close,
  runKey,
  commands,
  runCommand,
  openPalette,
  covered,
  reminders,
  keys,
  keysNow,
  status: appStatus,
  onError,
}: ChatProps) => {
  const { columns, rows } = useWindowSize();
  const { stdout } = useStdout();
  const plain = useIsScreenReaderEnabled();
  const theme = useContext(ThemeContext);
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
  const outgoing = useOutgoing(drafts, id);
  const permission = useDecision(
    active && !tiny && target.ready ? (selected?.approvalId ?? null) : null,
  );
  const { decision, decide } = permission;
  const [mouse, setMouse] = useState(true);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [selection, select] = useState<Selection | null>(null);
  const drag = useRef<"draft" | Press | null>(null);
  const [keysTop, setKeysTop] = useState(0);
  const [shiftEnter, setShiftEnter] = useState(false);
  const [pointed, setHovered] = useState<"back" | "palette" | null>(null);
  const hovered = covered ? null : pointed;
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
  /** Set once a Question or an approval is answered. An approval says what it came to. */
  const [answered, confirm] = useState<{ readonly outcome?: string } | null>(null);
  const [ready] = useState(() => ({ active: true }));
  useEffect(() => {
    ready.active = true;
    const away = drafts.visit(visit.thread.id);
    const leave =
      visit.settings &&
      source.lifecycle?.enter(visit.settings, visit.thread, (message) => {
        if (ready.active) notify(message);
        else onError(message);
      });
    return () => {
      ready.active = false;
      away();
      leave?.();
    };
  }, [visit, source, ready, onError, drafts]);

  const padding = columns >= 50 ? 2 : columns >= 14 ? 1 : 0;
  const width = Math.max(1, columns - 2 * padding);
  const size = Math.max(1, width - 2);
  const maxRows = Math.max(1, Math.min(8, Math.floor(rows / 3)));
  const editor = editorView(draft, size, maxRows);
  const unsentReason = approval && target.stale && draft.text !== "";
  const showEditor = !approval || decision === "deny" || unsentReason;
  const editable = showEditor && !unsentReason && status?.kind !== "busy";
  const offline = !connected || !!history.lost;
  const picker = usePicker({
    source,
    threadId: id,
    enabled: !selected && editable && !tiny && !keys,
    draft,
    current: () => drafts.get(field).draft,
    edit: (change) => drafts.edit(field, change),
  });
  const slash = useSlash({
    enabled: !selected && editable && !tiny && !keys,
    enabledNow: () => !target.current() && !keysNow(),
    draft,
    current: () => drafts.get(field).draft,
    edit: (change) => drafts.edit(field, change),
    commands,
    run: runCommand,
  });
  const title = chatTitle(current, visit.from, width, offline, hovered === "back");
  const inputHeight = showEditor ? editor.lines.length : target.ready ? 1 : 0;
  // A short pane keeps these rows for the conversation.
  const closing = showEditor && rows >= 16 ? 1 : 0;
  const problem = draft.warning ?? (status?.kind === "err" ? status.text : undefined);
  // An approval's last rows are what it allows. In a short pane an error leaves them alone.
  const problemLines =
    problem && !(approval && rows < 16)
      ? wrapLine(breakingWords([seg("× " + oneLine(problem), "err")], width), width).slice(
          0,
          Math.max(0, Math.min(3, rows - 5 - inputHeight - closing)),
        )
      : [];
  const unplaced = problem && !problemLines.length ? "× " + oneLine(problem) : null;
  // Beside the keys it would be cut to a few letters in a narrow pane.
  const crowded = unplaced !== null && cells(unplaced) > width - KEYS_ROOM ? unplaced : null;
  const banner =
    history.lost ??
    (!connected
      ? "Fleet disconnected · Ctrl R to retry"
      : !thread
        ? "Thread no longer in Fleet"
        : thread.archivedAt
          ? "Archived · read only"
          : (notice ??
            crowded ??
            (appStatus ? oneLine(appStatus.text) : null) ??
            history.error ??
            (history.loading
              ? "Loading older history…"
              : (view.native?.warning ??
                (view.recorded?.previousSession
                  ? "Older sessions · Regent history only"
                  : view.live?.clipped
                    ? "Some live activity shortened"
                    : "")))));
  const room = Math.max(1, rows - (keys ? 3 : 4 + inputHeight + closing + problemLines.length));
  const asked = target.pending.some((item) => item.what === "question");
  const reported = !keys && !offline ? thread : undefined;
  const waiting = reported ? waitingFor(reported, asked) : null;
  const working = !!reported && isWorking(reported) && room >= 2;
  // Its rows come out of the conversation, so the composer and the pointer's targets stay put.
  const aboveWork = room - (working ? 1 : 0);
  // It covers the conversation's last rows, so nothing moves when it opens or its rows change.
  const list = picker.view(width, aboveWork) ?? slash.view(width, aboveWork);
  const uncovered = aboveWork - (list?.lines.length ?? 0);
  // A blank row parts them where that leaves two lines to read: an approval's operation and its
  // directory.
  const needsGap = working && room >= 4;
  const [timeline] = useState(makeTimeline);
  // The Daemon's own row for a Message takes over from the one shown when it was sent. Older
  // pages can hold it too.
  const tail = view.latest.recorded;
  const saved = useMemo(
    () =>
      new Set(
        [...(view.recorded?.items ?? []), ...(tail?.items ?? [])].map((item) =>
          item.id.replace(/^message:/, ""),
        ),
      ),
    [view.recorded, tail],
  );
  // In the same commit, so that no key acts on a Message that has just left the screen.
  useLayoutEffect(() => {
    if (tail && outgoing.length) drafts.settle(id, saved, tail.before);
  }, [saved, tail, outgoing, drafts, id]);
  const editsFailed = !selected && draft.text === "";
  const entries = useMemo(() => {
    const rows = conversationRows(view);
    const unsaved = outgoing.filter((message) => !saved.has(message.id));
    const failed = unsaved.filter(isFailed);
    const last = failed.at(-1);
    const all = failed.length > 1 ? " all " + failed.length : "";
    const author =
      source.speaker === "human"
        ? "human"
        : source.speaker === "agent"
          ? "agent"
          : "unidentified agent";
    return [
      ...rows,
      ...unsaved.map((message): TimelineRow => {
        const { at, text } = message;
        const failure = isFailed(message)
          ? [
              message.state === "unknown"
                ? "Delivery unknown. A retry never sends it twice."
                : "Not sent · " + message.reason,
              ...(message === last
                ? ["Ctrl+R to retry" + all + (editsFailed ? " · ↑ to edit" : "")]
                : []),
            ]
          : undefined;
        const key = "message:" + message.id;
        return { id: key, kind: "message", author, at, text, ...(failure ? { failure } : {}) };
      }),
    ];
  }, [view, saved, outgoing, source.speaker, editsFailed]);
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
      return chatMarkdown(
        chatKeys({ shiftEnter, targets: !!selected || target.pending.length > 0 }).join("\n"),
        width,
        "prompt",
      ).map((row): ChatLine => ({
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
    shiftEnter,
    target.pending.length,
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
  const lastLine = lines.at(-1);
  // A typed blank line at the very end already parts the work from what is above it.
  const linesAvailable = aboveWork - (needsGap && !(lastLine && isBlank(lastLine)) ? 1 : 0);
  const end = Math.max(0, lines.length - linesAvailable);
  const held = selection?.session === session ? selection : null;
  const topOf = ({ start, height }: Press) =>
    topIndex(lines, Math.min(linesAvailable, height), start);
  const start = keys
    ? Math.min(keysTop, end)
    : held
      ? topOf(held)
      : topIndex(lines, linesAvailable, anchor);
  const inView = lines.slice(start, start + linesAvailable);
  // Further up, the line in that row is not blank, and gives way.
  const touches = needsGap && inView.length === aboveWork && !isBlank(inView.at(-1)!);
  const visible = touches ? inView.slice(0, -1) : inView;
  const detached = view.until !== undefined;
  const behind: Behind | undefined = detached
    ? { lines: null }
    : start < end
      ? { lines: end - start }
      : undefined;
  // With nothing below, there is no position to hold. Stay with what comes next.
  const following = !behind;
  useEffect(() => {
    if (!keys && following) setAnchor(null);
  }, [keys, following]);
  const [focused, focus] = useState(false);
  // An Inbox Message inside the loaded window may sit above the first screen.
  useEffect(() => {
    if (keys || !originId || focused || !view.native || tiny) return;
    const index = lines.findIndex((line) => line.id === "reply:" + originId && line.offset === -1);
    if (index < 0) return;
    focus(true);
    if (index < start) setAnchor(anchorAt(lines, index));
  }, [originId, focused, view.native, lines, start, tiny, keys]);
  const legible =
    !tiny && !keys && !covered && active ? visible.slice(0, uncovered).filter(showsText) : [];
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
  // In the same commit, so that it never drops a drag that began on the frame it drew.
  useLayoutEffect(() => {
    drag.current = null;
    select(null);
  }, [columns, rows, session, selected, target.stale, room]);
  useEffect(() => setHovered(null), [columns, rows, covered]);
  useLayoutEffect(() => {
    drag.current = null;
  }, [covered]);
  useLayoutEffect(() => setKeysTop(0), [keys]);
  history.reading.current = (!!anchor && (keys || !!behind)) || !!selection;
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
      return at === end ? null : anchorAt(lines, at);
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

  /** Both lists follow the draft after what changed it. */
  const track = (by: "typing" | "paste" | "other") => {
    picker.track(by);
    slash.track();
  };
  const blocked = () => {
    if (active && thread && !thread.archivedAt && target.ready && !keys) return false;
    notify("Cannot send here. Check the connection and target.");
    return true;
  };
  /** An ordinary Message leaves the composer at once. Its row says if it fails. */
  const sendMessage = () => {
    const data = drafts.get(field).draft;
    if (data.warning) return notify("Edit before sending · paste skipped");
    if (!data.text.trim() || blocked()) return;
    const undo = drafts.send(field, source, id, now());
    track("other");
    latest();
    // Keyboard and mouse use separate Ink/Node listeners. A click on the way back, read with
    // this Enter, takes the Message back.
    queueMicrotask(() => (closed.current ? undo() : void drafts.dispatch(id)));
  };
  const send = (input: Submission) => {
    if (blocked()) return;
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
        confirm(input.kind === "approval" ? { outcome: result.text } : {});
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
    } else if (data.text.trim() && selected?.questionId) {
      send({ kind: "question", questionId: selected.questionId, answer: data.text });
    }
  };

  const content = visible.map((item) => item.line);
  const highlight =
    held && lines[start]?.id === held.start.id && lines[start]?.offset === held.start.offset
      ? selectText(
          lines.slice(start, start + Math.max(linesAvailable, held.height)),
          held.from,
          held.to,
        )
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
  const textInput = (text: string, pasted = false) => {
    if (closed.current || tiny || keysNow() || !text || !currentViewport(stdout, columns, rows))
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
    if (next) return;
    track(pasted ? "paste" : "typing");
  };
  /** Chat's part of its bindings. */
  const chatActions: ChatActions = {
    page: (by) => scroll(by * Math.max(1, linesAvailable - 2)),
    latest,
    nextTarget: () => {
      if (status?.kind === "busy") return;
      sentence.current = null;
      target.cycle();
      decide(null);
      latest();
    },
    retry: () => {
      decide(null);
      if (active && drafts.retry(source, id)) return latest();
      if (!connected) reconnect();
      history.reconnect();
      target.refresh();
    },
    copy,
    toggleMouse: () => {
      setHovered(null);
      setMouse((value) => !value);
    },
    leave: () => {
      if (!permission.chosen()) return leaveChat();
      notify(null);
      decide(null);
    },
  };
  const onInput = (input: string, key: Key) => {
    if (closed.current) return;
    // Only a terminal with the Kitty protocol reports the type of event.
    if (key.eventType !== undefined) setShiftEnter(true);
    if (
      !tiny &&
      !keysNow() &&
      currentViewport(stdout, columns, rows) &&
      (picker.onKey(key) || slash.onKey(key))
    )
      return;
    const name = keyOf(input, key);
    if (key.escape) return void runKey("escape");
    if (tiny || !currentViewport(stdout, columns, rows)) return;
    drag.current = null;
    select(null);
    notify(null);
    confirm(null);
    if (keys !== keysNow()) return;
    if (name !== undefined && runKey(name)) return;
    if ((keys || key.ctrl || key.meta) && (key.upArrow || key.downArrow))
      return scroll(key.upArrow ? -1 : 1);
    if (keys) return;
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
      if (!selected) return slash.submit() ? undefined : sendMessage();
      // Keyboard and mouse use separate Ink/Node listeners. Let both process
      // this chunk so Back can invalidate an Enter regardless of listener order.
      const initial = drafts.get(field);
      queueMicrotask(() => {
        if (
          closed.current ||
          selected !== target.current() ||
          keysNow() ||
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
      if (!input || key.return || target.stale || !deliberatePress(key)) return;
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
    if (key.upArrow && !key.shift && editsFailed && outgoing.some(isFailed))
      return drafts.recall(field, id);
    if (!editable) return;
    const before = drafts.get(field).draft.text;
    drafts.edit(field, (d) => editDraft(d, input, key, size, maxRows));
    track(drafts.get(field).draft.text === before ? "other" : "typing");
  };

  const editorStart = 3 + room;
  const point = ({ column, row }: Motion): Point => ({
    col: Math.max(0, column - padding - 1),
    row: Math.max(0, Math.min(content.length - 1, row - 3)),
  });
  const moveCaret = ({ column, row }: Motion, extend: boolean) => {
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
    track("other");
  };
  const dragTo = (pos: Motion) => {
    if (drag.current === "draft") moveCaret(pos, true);
    else if (drag.current) {
      const held = drag.current;
      const top = topOf(held);
      const first = anchorAt(lines, start);
      // Work that ended since the press gave back rows above it. Count from the first of them.
      const press =
        first && start < top
          ? {
              ...held,
              from: { ...held.from, row: held.from.row + top - start },
              start: first,
              height: linesAvailable,
            }
          : held;
      drag.current = press;
      const { row, col } = point(pos);
      const to = { row: row + start - topOf(press), col };
      select(press.from.col !== to.col || press.from.row !== to.row ? { ...press, to } : null);
    }
  };
  const within = (column: number, span: { readonly start: number; readonly end: number } | null) =>
    span !== null && column > padding + span.start && column <= padding + span.end;
  const onBack = ({ column, row }: Motion) =>
    row === 1 && within(column, { start: 0, end: title.back });
  const onJump = ({ column, row }: Motion) =>
    !keys && row === editorStart && within(column, rule.jump);
  const onHint = ({ column, row }: Motion) => row === rows && within(column, foot.palette);
  const pointer: MouseHandlers = {
    viewport: { columns, rows },
    onWheel: (direction) => scroll(3 * direction),
    onMotion: (pos) => setHovered(onBack(pos) ? "back" : onHint(pos) ? "palette" : null),
    onClick: (pos) => {
      if (closed.current || pos.button !== "left") return;
      drag.current = null;
      select(null);
      if (onBack(pos)) return leaveChat();
      if (onJump(pos)) return latest();
      if (list && pos.row >= 3 + uncovered && pos.row < 3 + aboveWork)
        return list.click(pos.row - 3 - uncovered);
      if (onHint(pos)) return openPalette();
      if (pos.row >= 3 && pos.row < 3 + content.length) {
        const top = anchorAt(lines, start);
        drag.current = top && { from: point(pos), start: top, session, height: linesAvailable };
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
    onPaste: (text) => textInput(text, true),
    mouse: mouse && !tiny ? pointer : null,
    actions: chatActions,
    state: {
      behind: !!behind,
      targets: !!selected || target.pending.length > 0,
      selection: !!highlight || draft.anchor !== draft.cursor,
      mouse,
    },
    confirming: permission.chosen,
  }));

  const tabHint = [tab, "Tab " + target.next.split(" ")[0], "Tab"];
  const review = ["PgUp review", "PgUp"];
  const moreAbove = selected && lines[start]?.id === selected.key && cardContinues(lines[start]!);
  const keyHints: readonly KeyHint[] = keys
    ? ["Esc close", ["↑↓ scroll", "↑↓"]]
    : !mouse
      ? [["^T resume mouse", "^T mouse"]]
      : list
        ? list.hints
        : highlight || draft.anchor !== draft.cursor
          ? reminders
            ? ["^G copy", "^T terminal select"]
            : []
          : !target.ready
            ? [tabHint]
            : approval && !decision
              ? [...(moreAbove ? [review] : []), tabHint]
              : approval
                ? decision === "deny"
                  ? ["↵ deny", "Esc cancel", ...(moreAbove ? [review] : [])]
                  : // The choice beside it says how to cancel.
                    ["↵ confirm", ...(moreAbove ? [review] : []), "Esc cancel"]
                : selected && reminders
                  ? ["↵ answer"]
                  : [];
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
            ? ""
            : source.speaker === "agent"
              ? "Message as agent"
              : "Message as unidentified agent";
  // An answer hands the composer back to a Message begun before it.
  const restoredDraft = answered !== null && !selected && draft.text !== "";
  const rule = composerRule(width, restoredDraft ? "Message draft · unsent" : context, behind);
  // What came of the last answer, beside the keys so that no row moves.
  const outcome = answered?.outcome
    ? seg("✓ " + oneLine(answered.outcome), "ok")
    : unplaced !== null && banner !== unplaced
      ? seg(unplaced, "err")
      : status?.kind === "busy"
        ? seg(oneLine(status.text), "muted")
        : null;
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
          "action",
          true,
        ),
        ...line,
        ...(draft.text === "" && selected && !keys
          ? [seg(approval ? "Reason…" : "Your answer…", "muted")]
          : []),
      ])
    : target.ready
      ? [approvalLine(width, decision)]
      : [];
  const nothingSelected = draft.anchor === draft.cursor && !highlight;
  const foot = keyLine(width, {
    hints: keyHints,
    reminders,
    newline:
      reminders &&
      !keys &&
      !list &&
      mouse &&
      nothingSelected &&
      target.ready &&
      showEditor &&
      draft.text !== "",
    status: outcome && !keys ? [outcome] : [],
    waiting: waiting === null ? null : { reason: waiting, glyph: !plain },
    hovered: hovered === "palette",
  });
  const body = [...(highlight?.lines.slice(0, visible.length) ?? content)];
  while (body.length < aboveWork) body.push(blank);
  if (list) body.splice(uncovered, aboveWork - uncovered, ...list.lines);
  const upper: Line[] = keys
    ? [
        title.line,
        ruleLine(
          width,
          "Chat keys" + (end ? ` · ${start + 1}–${start + visible.length} / ${lines.length}` : ""),
          "action",
        ),
        ...body,
      ]
    : [title.line, ruleLine(width, banner, banner && !history.loading ? "warn" : "muted"), ...body];
  const lower: Line[] = [
    ...(keys
      ? []
      : [
          rule.line,
          ...inputLines,
          ...(closing ? [ruleLine(width, "", "muted", "muted")] : []),
          ...problemLines,
        ]),
    foot.line,
  ];
  const cursor =
    !tiny && editable && !keys && !covered && !highlight
      ? { x: padding + 2 + editor.cursorColumn, y: editorStart + editor.cursorRow }
      : undefined;
  setCursorPosition(cursor);
  const text = (part: readonly Line[]) =>
    h(
      Text,
      { wrap: "truncate-end" },
      part
        .map(
          (line) =>
            " ".repeat(tiny ? 0 : padding) +
            (formattedLine(clipLine(line, tiny ? columns : width), plain, theme) || " "),
        )
        .join("\n"),
    );
  return h(
    Box,
    { flexDirection: "column", height: rows, width: columns, overflow: "hidden" },
    ...(tiny
      ? [text([[seg(columns >= 18 ? "Resize · Esc back" : "Esc back", "muted")]])]
      : [text(upper), working && h(WorkingLine, { width, padding, cursor }), text(lower)]),
  );
};
