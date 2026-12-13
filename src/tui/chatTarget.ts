/** A Question or approval keeps its original id, even if the Inbox changes while typing. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TuiSettings } from "../config/Config.ts";
import { type Drafts, useField } from "./chatDrafts.ts";
import type { FleetThread } from "./fleetModel.ts";
import { approvalDirectory, type InboxRow, matchesApproval } from "./inboxRows.ts";
import { useInputState } from "./inputState.ts";
import type { InboxSource } from "./inboxSource.ts";

export interface Visit {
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

/** A Message someone started, or one still on its way, stays a Message. */
const messageHeld = (drafts: Drafts, id: string) => {
  const { draft, status } = drafts.get(chatField(id, null));
  return draft.text !== "" || status?.kind === "busy";
};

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
  const questions = open("question", items, id);
  return questions.length
    ? questionFor(questions, id, drafts)
    : (open("approval", items, id)[0] ?? null);
};

// The fallback must never accept a hidden approval.
export const chatFits = (columns: number, rows: number, target: InboxRow | null) =>
  rows >= 7 && columns >= (target?.what === "approval" ? 28 : 16);

interface Detail {
  readonly key: string;
  readonly body: string;
  readonly ready: boolean;
  readonly tool?: string;
}

const unavailable = "Item no longer open.";
const literal = (value: string) =>
  value.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (ch) =>
    ch === "\n" ? ch : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
const prompt = (key: string, body: string, tool?: string): Detail => {
  if (body.length > 65_536 || body.split("\n", 2049).length > 2048 || (tool && tool.length > 512))
    return {
      key,
      ready: false,
      body: "Too large to review here. Open the full request in the Inbox.",
    };
  return { key, body, ...(tool ? { tool } : {}), ready: true };
};
const describe = async (inbox: InboxSource, row: InboxRow, homeDir?: string): Promise<Detail> => {
  const { key, threadId, approvalId, questionId } = row;
  if (approvalId !== null) {
    const a = await inbox.approval(approvalId);
    if (matchesApproval(row, a)) {
      // Show the full request for a permission decision. Never substitute a tool summary.
      const input = JSON.stringify(a.input, null, 2);
      if (input.length > 65536)
        return {
          key,
          ready: false,
          body: "Call too large to review here. Open the approval in the Inbox.",
        };
      const cwd = approvalDirectory(row, a, homeDir);
      // JSON keeps quoted values, key boundaries and embedded control characters
      // unambiguous, even for an unfamiliar tool with nested arguments.
      const body = [a.title, a.reason, cwd ? "In  " + cwd : null, input].filter(Boolean).join("\n");
      return prompt(key, literal(body), literal(a.tool));
    }
  } else if (questionId !== null) {
    const q = await inbox.question(questionId);
    if (
      q &&
      q.id === questionId &&
      q.kind === "question" &&
      q.requesterId === threadId &&
      q.state === "open"
    ) {
      return prompt(key, q.task.length > 65536 ? q.task : literal(q.task));
    }
  }
  return { key, body: unavailable, ready: false };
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
  const pending = [...questions, ...open("approval", unresolved, id)];
  // Questions the reader chose to leave for a separate Message. Only a newer one
  // may take the composer back, even if a reconnect briefly empties the Inbox.
  const seen = useRef(new Set<string>());
  const [passed, pass] = useState<ReadonlySet<string>>(
    () => new Set(visit.origin?.what === "message" ? questions.map((item) => item.key) : []),
  );
  const [selected, select, latest] = useInputState(visit.initial);
  const { status } = useField(drafts, chatField(id, null));
  const held = messageHeld(drafts, id);
  const wasHeld = useRef(held);
  const next = questionFor(
    questions.filter((item) => !passed.has(item.key)),
    id,
    drafts,
  );
  // Writing a Message keeps the Question last read in sight.
  const read = useRef<string | null>(null);
  useLayoutEffect(() => {
    for (const { key } of questions) seen.current.add(key);
    if (selected?.what === "question") read.current = selected.key;
    const cleared = wasHeld.current && !held && status?.kind !== "ok";
    wasHeld.current = held;
    if (latest.current) return;
    // Someone who clears a Message may be about to retype it. Only sending it
    // hands the composer back.
    if (cleared) return pass(new Set(seen.current));
    // A key read since this render may have started a Message.
    if (next && !messageHeld(drafts, id)) select(next);
  });
  const shown =
    selected ?? questions.find((item) => item.key === read.current) ?? questions[0] ?? null;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [attempt, refresh] = useState(0);
  const isOpen = (row: InboxRow) => pending.some((item) => item.key === row.key);
  const stale = !!selected && !isOpen(selected);
  // A Question's task is fixed by its id. Switching to a Message and back
  // must not turn a reviewed Question into a loading placeholder while the
  // user is answering. The live Inbox and the answer command check closure.
  // Keep it after it closes too, beside the answer that was not sent.
  const knownQuestion = shown?.what === "question" && detail?.key === shown.key && detail.ready;
  useEffect(() => {
    if (!online || (stale && !knownQuestion)) return setDetail(null);
    if (!shown || knownQuestion) return;
    let active = true;
    setDetail(null);
    void describe(inbox, shown, visit.homeDir).then(
      (value) => {
        if (active) setDetail(value);
      },
      () => {
        if (active)
          setDetail({
            key: shown.key,
            body: "Details unavailable. Ctrl R to retry.",
            ready: false,
          });
      },
    );
    return () => {
      active = false;
    };
  }, [inbox, shown, online, stale, knownQuestion, attempt, visit.homeDir]);
  const loaded = detail?.key === shown?.key ? detail : null;
  /** Where Tab goes from an item, or from the Message. Null is the Message. */
  const after = (from: InboxRow | null) => {
    if (from && !isOpen(from)) return next;
    return pending[pending.findIndex((item) => item.key === from?.key) + 1] ?? null;
  };
  const place = (row: InboxRow | null) => {
    const at = questions.findIndex((item) => item.key === row?.key);
    return at < 0 || questions.length < 2 ? "" : ` ${at + 1} of ${questions.length}`;
  };
  const following = after(selected);
  return {
    selected,
    /** The target, or the Question that stays in sight while writing a Message. */
    shown,
    current: () => latest.current,
    stale,
    pending,
    /** " 1 of 2", when several Questions are open. */
    place: place(shown),
    next: following ? following.what + place(following) : "message",
    tool: loaded?.tool,
    body: !shown ? "" : stale && !knownQuestion ? unavailable : (loaded?.body ?? "Loading…"),
    /** Whether `body` is the text of `shown`, not a placeholder for it. */
    loaded: !stale && loaded?.ready === true,
    ready: !selected || (!stale && loaded?.ready === true),
    resolved: (row: InboxRow) => {
      resolve((keys) => [...keys, row.key]);
      if (latest.current?.key === row.key) select(null);
    },
    refresh: () => {
      setDetail(null);
      refresh((n) => n + 1);
    },
    cycle: () => {
      const from = latest.current;
      const to = after(from);
      // Leaving a closed item for a Message declines no open Question.
      if (!to && (!from || isOpen(from))) pass(new Set(seen.current));
      select(to);
    },
  };
};
