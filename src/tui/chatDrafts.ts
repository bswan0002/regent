/** A draft is local to this TUI, its Thread and its actual addressee (Message or request id).
 * Keep an outstanding write across Escape. Re-opening must never submit it a second time. */
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useSyncExternalStore } from "react";
import { type Authored, emptyDraft, type Draft, restoreDraft } from "./chatEditor.ts";
import type { ChatSource, Submission, Submitted } from "./chatSource.ts";
import type { InboxRow } from "./inboxRows.ts";
import { busy, err, type Status } from "./statusLine.ts";

const UNCERTAIN = "Delivery uncertain. Retry unchanged to check.";

type Sender = Pick<ChatSource, "prepare">;

/** One command and its id. Running it again never acts twice. */
interface Prepared {
  readonly id: string;
  readonly input: string;
  readonly run: ReturnType<ChatSource["prepare"]>;
}

interface Field {
  readonly draft: Draft;
  readonly status?: Status;
  readonly retry?: Prepared;
  /** Its text went to the outbox, rather than being cleared. */
  readonly sent?: true;
}
const blank: Field = { draft: emptyDraft };

/**
 * A Message shown before the Daemon's own row for it. As with t3code's optimisticUserMessages,
 * the client picks the Message's id, so the saved row replaces this one even when the
 * acknowledgement is late or lost.
 */
export interface Outgoing extends Authored {
  /** The Message's id: its command's, unless an older Daemon picked another. */
  readonly id: string;
  readonly command: Prepared;
  readonly at: number;
  readonly state: "waiting" | "sending" | "accepted" | "refused" | "unknown";
  readonly reason?: string;
  /** The tail's cursor when the Daemon took it. Only a later tail can have left it behind. */
  readonly takenAt?: { readonly cursor: Cursor };
}
/** Where the tail of the history begins. Every tail the Daemon sends has its own object, and a
 * receipt that changes the rows on screen keeps it. */
type Cursor = { readonly at: number } | undefined;
const none: readonly Outgoing[] = [];

export const isFailed = ({ state }: Outgoing) => state === "refused" || state === "unknown";

const prepare = (source: Sender, threadId: string, input: Submission): Prepared => {
  const id = SecureRandom.uuidV4Unsafe();
  return { id, input: JSON.stringify(input), run: source.prepare(threadId, input, id) };
};

const submission = ({ text, mentions }: Authored): Submission => ({
  kind: "message",
  body: text,
  ...(mentions.length ? { mentions } : {}),
});

const waiting = (command: Prepared, { text, mentions }: Authored, at: number): Outgoing => ({
  id: command.id,
  command,
  text,
  mentions,
  at,
  state: "waiting",
});

/** The same command again for the same input, so that a retry never acts twice. */
const reuse = (
  retry: Prepared | undefined,
  source: Sender,
  threadId: string,
  input: Submission,
): Prepared => (retry?.input === JSON.stringify(input) ? retry : prepare(source, threadId, input));

const run = (command: Prepared) =>
  command.run().catch((): Submitted => ({ ...err(UNCERTAIN), uncertain: true }));

/** `onFailure` hears of a Message that failed while its Chat was closed. */
export const makeDrafts = (onFailure: (message: string) => void = () => {}) => {
  const fields = new Map<string, Field>();
  const outboxes = new Map<string, readonly Outgoing[]>();
  const addressees = new Map<string, InboxRow>();
  const visiting = new Set<string>();
  const sending = new Set<string>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const get = (key: string) => fields.get(key) ?? blank;
  const set = (key: string, next: Field) => {
    fields.delete(key);
    fields.set(key, next);
    // Don't retain a transcript of submitted drafts or a growing undo stack per visit.
    if (fields.size > 12) {
      for (const [id, field] of fields) {
        // Text that was never sent is the user's, however many Threads they visit.
        if (id === key || field.status?.kind === "busy" || field.draft.text) continue;
        fields.delete(id);
        break;
      }
    }
    changed();
  };
  const outgoing = (threadId: string) => outboxes.get(threadId) ?? none;
  const setOutgoing = (threadId: string, next: readonly Outgoing[]) => {
    // What failed comes last. Nothing moves when the Daemon saves the Messages after it.
    const ordered = [...next.filter((message) => !isFailed(message)), ...next.filter(isFailed)];
    if (next.length) outboxes.set(threadId, ordered);
    else outboxes.delete(threadId);
    changed();
  };
  const replace = (threadId: string, id: string, ...next: readonly Outgoing[]) =>
    setOutgoing(
      threadId,
      outgoing(threadId).flatMap((message) => (message.id === id ? next : [message])),
    );
  const keep = (threadId: string, wanted: (message: Outgoing) => boolean) => {
    const before = outgoing(threadId);
    const after = before.filter(wanted);
    if (after.length < before.length) setOutgoing(threadId, after);
  };
  /** Send what waits, one at a time, so a slow Message cannot arrive after a later one. */
  const dispatch = async (threadId: string) => {
    if (sending.has(threadId)) return;
    sending.add(threadId);
    for (;;) {
      const next = outgoing(threadId).find(({ state }) => state === "waiting");
      if (!next) break;
      replace(threadId, next.id, { ...next, state: "sending" });
      const result = await run(next.command);
      // The Daemon's own row can settle it before the acknowledgement.
      if (!outgoing(threadId).some(({ id }) => id === next.id)) continue;
      if (result.kind === "ok") {
        // An older Daemon picks its own id.
        const accepted = { ...next, id: result.messageId ?? next.id, state: "accepted" } as const;
        replace(threadId, next.id, ...(visiting.has(threadId) ? [accepted] : []));
        continue;
      }
      const state = result.uncertain ? "unknown" : "refused";
      setOutgoing(threadId, [
        ...outgoing(threadId).filter(({ id }) => id !== next.id),
        { ...next, state, reason: result.text },
      ]);
      if (!visiting.has(threadId))
        onFailure(
          state === "unknown"
            ? "Message delivery unknown. Open its chat to retry."
            : `Message not sent: ${result.text} Open its chat to retry.`,
        );
    }
    sending.delete(threadId);
  };
  return {
    get,
    /** What the composer answered when the Thread's Chat last closed, or null for a Message. */
    addressee: (threadId: string) => addressees.get(threadId) ?? null,
    address: (threadId: string, target: InboxRow | null) => {
      if (target) addressees.set(threadId, target);
      else addressees.delete(threadId);
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit: (key: string, change: (draft: Draft) => Draft) => {
      const current = get(key);
      if (current.status?.kind === "busy") return;
      const draft = change(current.draft);
      if (draft !== current.draft)
        set(key, { draft, ...(current.retry ? { retry: current.retry } : {}) });
    },
    submit: async (key: string, source: Sender, threadId: string, input: Submission) => {
      const current = get(key);
      if (current.status?.kind === "busy") return;
      const retry = reuse(current.retry, source, threadId, input);
      set(key, { draft: current.draft, status: busy("Sending…") });
      const status = await run(retry);
      set(
        key,
        status.kind === "ok"
          ? { draft: emptyDraft, status }
          : { draft: current.draft, status, ...(status.uncertain ? { retry } : {}) },
      );
      return status;
    },
    outgoing,
    dispatch,
    /** While Chat is open, an accepted Message stays until the Daemon's row replaces it. */
    visit: (threadId: string) => {
      visiting.add(threadId);
      return () => {
        visiting.delete(threadId);
        keep(threadId, ({ state }) => state !== "accepted");
      };
    },
    /** Move the draft to the outbox, for `dispatch`. Returns how to take it back before that. */
    send: (key: string, source: Sender, threadId: string, at: number) => {
      const { draft, retry } = get(key);
      const command = reuse(retry, source, threadId, submission(draft));
      const message = waiting(command, draft, at);
      set(key, { draft: emptyDraft, sent: true });
      setOutgoing(threadId, [...outgoing(threadId), message]);
      return () => {
        if (!outgoing(threadId).includes(message)) return;
        replace(threadId, message.id);
        set(key, {
          draft: restoreDraft(message, get(key).draft),
          ...(retry ? { retry } : {}),
        });
      };
    },
    /** Send every failed Message again: as itself when it may have arrived, else as a new one. */
    retry: (source: Sender, threadId: string) => {
      const messages = outgoing(threadId);
      if (!messages.some(isFailed)) return false;
      setOutgoing(
        threadId,
        messages.map((message) => {
          if (!isFailed(message)) return message;
          const command =
            message.state === "unknown"
              ? message.command
              : prepare(source, threadId, submission(message));
          return waiting(command, message, message.at);
        }),
      );
      void dispatch(threadId);
      return true;
    },
    /** Take the last failed Message back into an empty draft. Unchanged, it is still itself. */
    recall: (key: string, threadId: string) => {
      const message = outgoing(threadId).findLast(isFailed);
      if (!message || get(key).draft.text) return;
      const { command, state } = message;
      replace(threadId, message.id);
      set(key, {
        draft: restoreDraft(message),
        ...(state === "unknown" ? { retry: command } : {}),
      });
    },
    /** Drop the Messages the Daemon shows itself, and those it took whose rows are older than
     * the tail it sends. */
    settle: (threadId: string, saved: ReadonlySet<string>, cursor: Cursor) => {
      const before = outgoing(threadId);
      const after = before.flatMap((message) => {
        if (saved.has(message.id)) return [];
        if (message.state !== "accepted") return [message];
        if (!message.takenAt) return [{ ...message, takenAt: { cursor } }];
        const left = cursor && cursor !== message.takenAt.cursor && message.at < cursor.at;
        return left ? [] : [message];
      });
      if (after.length < before.length || after.some((message, i) => message !== before[i]))
        setOutgoing(threadId, after);
    },
  };
};
export type Drafts = ReturnType<typeof makeDrafts>;

export const useField = (book: Drafts, key: string) =>
  useSyncExternalStore(book.subscribe, () => book.get(key));

export const useOutgoing = (book: Drafts, threadId: string) =>
  useSyncExternalStore(book.subscribe, () => book.outgoing(threadId));
