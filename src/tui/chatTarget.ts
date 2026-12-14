/** A Question or approval keeps its original id, even if the Inbox changes while typing. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TuiSettings } from "../config/Config.ts";
import { callText, type CallText, fitsReview, literal } from "./chatApproval.ts";
import { type Drafts, useField } from "./chatDrafts.ts";
import type { FleetThread } from "./fleetModel.ts";
import { approvalDirectory, type InboxRow, matchesApproval } from "./inboxRows.ts";
import { useInputState } from "./inputState.ts";
import type { InboxSource } from "./inboxSource.ts";

export interface Visit {
  /** Tells this visit from any other, of the same Thread too. */
  readonly serial: number;
  readonly thread: FleetThread;
  readonly from: "Fleet" | "Inbox";
  readonly origin: InboxRow | null;
  readonly initial: InboxRow | null;
  /** An invalid config still lets the user read Chat. Neither local command may run. */
  readonly settings: TuiSettings | null;
  readonly homeDir?: string;
}

const open = (what: InboxRow["what"], items: readonly InboxRow[], id: string) =>
  items.filter((item) => item.threadId === id && item.what === what);

export const chatField = (id: string, target: InboxRow | null) =>
  JSON.stringify([id, target?.key ?? null]);

/** A Message someone started stays a Message. */
const messageHeld = (drafts: Drafts, id: string) =>
  drafts.get(chatField(id, null)).draft.text !== "";

/** The Question that plain typing answers, unless a Message is under way: the one
 * with a saved answer, else the oldest. */
const questionFor = (questions: readonly InboxRow[], id: string, drafts: Drafts) =>
  messageHeld(drafts, id)
    ? null
    : (questions.find((item) => drafts.get(chatField(id, item)).draft.text !== "") ??
      questions[0] ??
      null);

export const firstTarget = (
  items: readonly InboxRow[],
  id: string,
  origin: InboxRow | null,
  drafts: Drafts,
) => {
  if (origin?.what === "question" || origin?.what === "approval") return origin;
  // The reader picked this Message, so the reply goes to it.
  if (origin?.what === "message") return null;
  // An answer left unsent keeps its Question, even one that closed meanwhile: Chat then says so.
  // Another Question must never take the text.
  const left = drafts.addressee(id);
  if (left && drafts.get(chatField(id, left)).draft.text !== "") return left;
  const questions = open("question", items, id);
  if (questions.length) return questionFor(questions, id, drafts);
  // Its card is in sight either way, so a Message already begun keeps the composer.
  return messageHeld(drafts, id) ? null : (open("approval", items, id)[0] ?? null);
};

// The fallback must never accept a hidden approval.
export const chatFits = (columns: number, rows: number, target: InboxRow | null) =>
  rows >= 7 && columns >= (target?.what === "approval" ? 28 : 16);

/** What was asked, or a sentence that says why it cannot be answered yet. */
interface Detail<T> {
  readonly key: string;
  readonly body: T | string;
  readonly ready: boolean;
}

const unavailable = "Item no longer open.";
const refused = (key: string, body: string): Detail<never> => ({ key, body, ready: false });
const tooLarge = "Too large to review here. Open the full request in the Inbox.";

const readCall = async (
  inbox: InboxSource,
  row: InboxRow,
  homeDir?: string,
): Promise<Detail<CallText>> => {
  const { key, approvalId } = row;
  const a = approvalId === null ? null : await inbox.approval(approvalId);
  if (!a || !matchesApproval(row, a)) return refused(key, unavailable);
  // Show the full request for a permission decision. Never substitute a tool summary.
  const body = callText(a, approvalDirectory(row, a, homeDir));
  return body ? { key, body, ready: true } : refused(key, tooLarge);
};

const readQuestion = async (inbox: InboxSource, row: InboxRow): Promise<Detail<string>> => {
  const { key, threadId, questionId } = row;
  const q = questionId === null ? null : await inbox.question(questionId);
  if (
    !q ||
    q.id !== questionId ||
    q.kind !== "question" ||
    q.requesterId !== threadId ||
    q.state !== "open"
  )
    return refused(key, unavailable);
  const body = literal(q.task.slice(0, 65_537));
  return fitsReview(body) ? { key, body, ready: true } : refused(key, tooLarge);
};

/**
 * A request's text is fixed by its id, so one that was read stays while the user switches
 * to a Message and back. The live Inbox and the answer command check closure.
 */
const useDetail = <T>(
  read: (inbox: InboxSource, row: InboxRow, homeDir?: string) => Promise<Detail<T>>,
  inbox: InboxSource,
  row: InboxRow | null,
  online: boolean,
  closed: boolean,
  attempt: number,
  homeDir: string | undefined,
) => {
  const [detail, setDetail] = useState<(Detail<T> & { readonly attempt: number }) | null>(null);
  const loaded = detail?.key === row?.key && detail?.attempt === attempt ? detail : null;
  const known = loaded?.ready === true;
  useEffect(() => {
    if (!online) return setDetail(null);
    if (!row || known || closed) return;
    let active = true;
    const set = (value: Detail<T>) => {
      if (active) setDetail({ ...value, attempt });
    };
    void read(inbox, row, homeDir).then(set, () =>
      set(refused(row.key, "Details unavailable. Ctrl R to retry.")),
    );
    return () => {
      active = false;
    };
  }, [read, inbox, row, online, closed, known, attempt, homeDir]);
  return loaded;
};

export const useTarget = (
  visit: Visit,
  items: readonly InboxRow[],
  inbox: InboxSource,
  online: boolean,
  drafts: Drafts,
) => {
  const { id } = visit.thread;
  // An item stays in the Inbox for a moment after this visit resolves it.
  const [resolved, resolve] = useState<readonly string[]>([]);
  const unresolved = items.filter((item) => !resolved.includes(item.key));
  const questions = open("question", unresolved, id);
  const approvals = open("approval", unresolved, id);
  const pending = [...questions, ...approvals];
  // Questions the reader chose to leave for a separate Message. Only a newer one
  // may take the composer back, even if a reconnect briefly empties the Inbox.
  const seen = useRef(new Set<string>());
  const [passed, pass] = useState<ReadonlySet<string>>(
    () => new Set(visit.origin?.what === "message" ? questions.map((item) => item.key) : []),
  );
  const [selected, select, latest] = useInputState(visit.initial);
  const { sent } = useField(drafts, chatField(id, null));
  const held = messageHeld(drafts, id);
  const wasHeld = useRef(held);
  const next = questionFor(
    questions.filter((item) => !passed.has(item.key)),
    id,
    drafts,
  );
  useEffect(() => () => drafts.address(id, latest.current), [drafts, id, latest]);
  // Writing a Message keeps the Question last read in sight.
  const read = useRef<string | null>(null);
  useLayoutEffect(() => {
    for (const { key } of questions) seen.current.add(key);
    if (selected?.what === "question") read.current = selected.key;
    const cleared = wasHeld.current && !held && !sent;
    wasHeld.current = held;
    if (latest.current) return;
    // Someone who clears a Message may be about to retype it. Only sending it
    // hands the composer back.
    if (cleared) return pass(new Set(seen.current));
    // A key read since this render may have started a Message.
    if (next && !messageHeld(drafts, id)) select(next);
  });
  const deciding = selected?.what === "approval";
  const question = deciding
    ? null
    : (selected ?? questions.find((item) => item.key === read.current) ?? questions[0] ?? null);
  const approval = deciding ? selected : (approvals[0] ?? null);
  const [attempt, refresh] = useState(0);
  const isOpen = (row: InboxRow) => pending.some((item) => item.key === row.key);
  const stale = !!selected && !isOpen(selected);
  // A closed Question stays in sight beside the answer that was not sent.
  const asked = useDetail(readQuestion, inbox, question, online, stale, attempt, visit.homeDir);
  const call = useDetail(
    readCall,
    inbox,
    approval,
    online,
    deciding && stale,
    attempt,
    visit.homeDir,
  );
  /** Where Tab goes from an item, or from the Message. Null is the Message. */
  const after = (from: InboxRow | null) => {
    if (from && !isOpen(from)) return next;
    return pending[pending.findIndex((item) => item.key === from?.key) + 1] ?? null;
  };
  const place = (row: InboxRow | null) => {
    const alike = row?.what === "approval" ? approvals : questions;
    const at = alike.findIndex((item) => item.key === row?.key);
    return at < 0 || alike.length < 2 ? "" : ` ${at + 1} of ${alike.length}`;
  };
  const following = after(selected);
  return {
    selected,
    /** The Question being answered, or the one that stays in sight while writing a Message. */
    question: question && {
      key: question.key,
      /** " 1 of 2", when several are open. */
      place: place(question),
      /** Whether `body` is the Question, not a placeholder for it. */
      loaded: !stale && asked?.ready === true,
      body: stale && !asked?.ready ? unavailable : (asked?.body ?? "Loading…"),
    },
    /** The call being decided, or the first that waits while the composer holds something else. */
    approval: approval && {
      key: approval.key,
      place: place(approval),
      call:
        deciding && stale
          ? "Answered elsewhere, cancelled or expired."
          : (call?.body ?? "Loading…"),
    },
    current: () => latest.current,
    stale,
    pending,
    nextIsApproval: following?.what === "approval",
    next: following ? following.what + place(following) : "message",
    ready: !selected || (!stale && (deciding ? call : asked)?.ready === true),
    resolved: (row: InboxRow) => {
      resolve((keys) => [...keys, row.key]);
      if (latest.current?.key === row.key) select(null);
    },
    refresh: () => refresh((n) => n + 1),
    cycle: () => {
      const from = latest.current;
      const to = after(from);
      // Leaving a closed item for a Message declines no open Question.
      if (!to && (!from || isOpen(from))) pass(new Set(seen.current));
      select(to);
    },
  };
};
