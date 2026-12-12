/**
 * The conversation belongs to one visit. The wire carries replaceable windows, never
 * unacknowledged token deltas. Earlier pages extend those windows at the opposite end.
 * As with t3code's threadSnapshotBody, the cursor advances only with the page it describes.
 */
import type {
  ChatEntry,
  ChatEvent,
  Earlier,
  LiveEvent,
  NativeEvent,
  RecordedEvent,
} from "./operations.ts";

interface Windows {
  readonly recorded?: RecordedEvent;
  readonly native?: NativeEvent;
  readonly live?: LiveEvent;
}

export interface Conversation extends Windows {
  /** A bounded, fresh landing place even when reading thousands of rows back. */
  readonly latest: Windows;
  /** Newer rows fell out of the reading window. End returns to latest. */
  readonly until?: number;
}

export const emptyConversation: Conversation = { latest: {} };

const MAX_ROWS = 1024;
const MAX_CHARS = 1024 * 1024;

type Page = RecordedEvent | NativeEvent;

const join = (older: readonly ChatEntry[], newer: readonly ChatEntry[]) => {
  const known = new Set(newer.map((item) => item.id));
  return [...older.filter((item) => !known.has(item.id)), ...newer];
};

/** Advance the oldest boundary first. Otherwise thousands of tools may hide a hole
 * between a handful of durable Messages. An empty native page can still have a cursor. */
const edges = ({ recorded, native }: Windows) => ({
  records: recorded?.before?.at ?? -1,
  transcript: native?.before === undefined ? -1 : (native.items[0]?.at ?? Number.MAX_SAFE_INTEGER),
});

export const previousPage = (view: Conversation): Earlier | undefined => {
  const { recorded, native } = view;
  if (!recorded || !native) return undefined;
  const { records, transcript } = edges(view);
  if (records < 0 && transcript < 0) return undefined;
  return {
    session: recorded.session,
    ...(records >= transcript && recorded.before ? { recorded: recorded.before } : {}),
    ...(transcript >= records && native.before ? { native: native.before } : {}),
  };
};

const pageLimit = (items: readonly ChatEntry[]) => {
  let size = 0;
  for (let i = 0; i < items.length; i++) {
    size += items[i]!.text.length;
    if (i >= MAX_ROWS || size > MAX_CHARS) return i;
  }
  return items.length;
};

/** A newer snapshot supersedes the suffix including deletions and edits. If no row
 * overlaps after a disconnect or a branch switch, use the new cursor to bridge the gap. */
const refresh = (current: Page | undefined, incoming: Page): Page => {
  const first = incoming.items[0];
  if (!first || !current || !incoming.before) return incoming;
  const start = current.items.findIndex((row) => row.id === first.id);
  if (start < 0) return incoming;
  const items = join(current.items.slice(0, start), incoming.items);
  if (pageLimit(items) < items.length) return incoming;
  if (current.type === "native" && incoming.type === "native" && incoming.warning) {
    return { ...current, items, warning: incoming.warning };
  }
  return { ...current, items };
};

export const receive = (view: Conversation, event: ChatEvent, request?: Earlier): Conversation => {
  if (event.session !== view.recorded?.session) {
    if (event.type !== "recorded" || request) return view;
    return { recorded: event, latest: { recorded: event } };
  }
  if (request) {
    if (request.session !== event.session || event.type === "live") return view;
    const current = view[event.type];
    const cursor = request[event.type];
    if (!current || cursor === undefined || current.before !== cursor) return view;
    const items = join(event.items, current.items);
    const end = pageLimit(items);
    const page = { ...event, items: items.slice(0, end) };
    if (end === items.length) return { ...view, [event.type]: page };
    const until = Math.min(view.until ?? Infinity, items[end - 1]!.at);
    return { ...view, [event.type]: page, until };
  }
  const latest = { ...view.latest, [event.type]: event };
  if (view.until !== undefined) return { ...view, latest };
  if (event.type === "live") return { ...view, latest, live: event };
  return { ...view, latest, [event.type]: refresh(view[event.type], event) };
};

export const toLatest = (view: Conversation): Conversation =>
  view.until === undefined ? view : { ...view.latest, latest: view.latest };

/** Alternate keys let a reading anchor follow a streamed row onto the transcript. */
export type ConversationRow = ChatEntry & { readonly aliases?: readonly string[] };

const combine = (primary: ChatEntry, other: ConversationRow): ConversationRow => ({
  ...primary,
  aliases: [other.id, ...(other.aliases ?? [])],
});

const truncated = "\n[… truncated]";
const sameBody = (a: string, b: string) =>
  a === b ||
  (a.endsWith(truncated) && b.startsWith(a.slice(0, -truncated.length))) ||
  (b.endsWith("…") && b.length > 8192 && a.startsWith(b.slice(0, -1)));

const sameFinal = (entry: ChatEntry, candidate: ChatEntry) =>
  entry.startedAt !== undefined &&
  candidate.kind === "assistant" &&
  candidate.status !== "streaming" &&
  candidate.at >= entry.startedAt - 2000 &&
  candidate.at <= entry.at + 2000 &&
  sameBody(entry.text, candidate.text);

const sameDelivery = (entry: ChatEntry, candidate: ChatEntry) =>
  entry.deliveredAt !== undefined &&
  entry.author === "human" &&
  candidate.kind === "user" &&
  Math.abs(candidate.at - entry.deliveredAt) <= 5000 &&
  sameBody(entry.text, candidate.text);

const liveKey = (entry: ChatEntry) =>
  entry.kind === "tool"
    ? entry.toolId === undefined
      ? undefined
      : "call:" + entry.toolId
    : entry.nativeId === undefined
      ? undefined
      : "part:" + entry.nativeId;

/**
 * Only match across sources, one to one, newest first. pi RPC has no session entry id.
 * Regent's ledger has a time interval for a final but usually no native id. Two equal
 * messages from the same source (including at exactly the same time) both survive.
 */
export const conversationRows = (view: Conversation): readonly ConversationRow[] => {
  const native = view.native?.items ?? [];
  const captured = new Map<number, ConversationRow>();
  const live: ConversationRow[] = [];
  for (const entry of (view.live?.items ?? []).toReversed()) {
    const key = liveKey(entry);
    const index = native.findLastIndex(
      (row, i) =>
        !captured.has(i) &&
        ((key !== undefined && liveKey(row) === key) ||
          (entry.kind === "assistant" &&
            row.kind === "assistant" &&
            entry.status !== "streaming" &&
            Math.abs(row.at - entry.at) <= 5000 &&
            entry.text === row.text)),
    );
    if (index < 0) live.push(entry);
    else {
      const row = native[index]!;
      const current = row.kind === "notice" ? row : { ...entry, at: row.at, id: row.id };
      captured.set(index, combine(current, entry));
    }
  }
  const other: ConversationRow[] = [
    ...native.map((item, i) => captured.get(i) ?? item),
    ...live.reverse(),
  ];
  const paired = new Set<number>();
  const recorded: ConversationRow[] = [];
  for (const entry of (view.recorded?.items ?? []).toReversed()) {
    const index =
      entry.kind === "assistant" || entry.kind === "message"
        ? other.findLastIndex(
            (row, i) =>
              !paired.has(i) &&
              (entry.kind === "assistant" ? sameFinal(entry, row) : sameDelivery(entry, row)),
          )
        : -1;
    if (index < 0) recorded.push(entry);
    else {
      paired.add(index);
      const row = other[index]!;
      const value =
        entry.kind === "assistant"
          ? {
              ...entry,
              at: row.at,
              text: entry.text.length < row.text.length ? row.text : entry.text,
            }
          : entry;
      recorded.push(combine(value, row));
    }
  }
  const { records, transcript } = edges(view);
  const start = Math.max(records, transcript === Number.MAX_SAFE_INTEGER ? -1 : transcript);
  const end = view.until ?? Infinity;
  return [...recorded.reverse(), ...other.filter((_, i) => !paired.has(i))]
    .filter((row) => row.at >= start && row.at <= end)
    .sort((a, b) => a.at - b.at);
};
