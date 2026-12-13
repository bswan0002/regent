/**
 * The conversation belongs to one visit. The wire carries replaceable windows, never
 * unacknowledged token deltas. Earlier pages extend those windows at the opposite end.
 * As with t3code's threadSnapshotBody, the cursor advances only with the page it describes.
 */
import { cleanText } from "../harness/historyPage.ts";
import type {
  ChatEntry,
  ChatEvent,
  PageRequest,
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
const MAX_BREAKS = 16_384;
const breaks = new WeakMap<ChatEntry, number>();
const hardBreaks = (entry: ChatEntry) => {
  const known = breaks.get(entry);
  if (known !== undefined) return known;
  const count = (value: string) => value.match(/\r\n?|[\n\u2028\u2029]/g)?.length ?? 0;
  const n = count(entry.text) + (entry.question ? count(entry.question) : 0);
  breaks.set(entry, n);
  return n;
};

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

export const previousPage = (view: Conversation): PageRequest | undefined => {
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

// An individual page already has wire limits. Keep it whole even if very
// dense so its cursor never skips rows. Limit the pages we retain with it.
const pageLimit = (items: readonly ChatEntry[]) => {
  let size = 0;
  let lines = 0;
  for (let i = 0; i < items.length; i++) {
    const row = items[i]!;
    size += row.text.length + (row.question?.length ?? 0);
    lines += hardBreaks(row);
    if (i >= MAX_ROWS || size > MAX_CHARS || lines > MAX_BREAKS) return i;
  }
  return items.length;
};

/** A newer snapshot supersedes the suffix including deletions and edits. If no row
 * overlaps after a disconnect or a branch switch, use the new cursor to bridge the gap. */
const refresh = (current: Page | undefined, incoming: Page): Page | undefined => {
  const first = incoming.items[0];
  if (!current || !incoming.before) return incoming;
  const start = current.items.findIndex((row) => row.id === first?.id);
  if (start < 0) {
    const last = current.items.at(-1);
    // A burst can exceed one tail window. Do not claim adjacency across unseen rows.
    return last && (!first || first.at >= last.at) ? undefined : incoming;
  }
  const items = join(current.items.slice(0, start), incoming.items);
  if (items.length > incoming.items.length && pageLimit(items) < items.length) return undefined;
  const page = { ...incoming, items };
  if (current.before === undefined) delete page.before;
  else page.before = current.before;
  return page;
};

/** A missing tail before newer pages is a gap. A shorter branch is a rewind. */
const rewind = (view: Conversation, event: NativeEvent) => {
  const last = view.latest.native?.items.at(-1) ?? view.native?.items.at(-1);
  if (!last || event.items.some((row) => row.id === last.id)) return false;
  return !event.before || (event.items[0]?.at ?? Infinity) < last.at;
};

/** A withdrawn response can survive in either window, even under a different live id. */
const retract = <A extends Windows>(windows: A, event: ChatEvent): A => {
  if (event.type === "recorded") return windows;
  const notices = event.items.filter((row) => row.kind === "notice");
  if (!notices.length) return windows;
  const byId = new Map(notices.map((n) => [n.id, n]));
  const byNative = new Map(notices.map((n) => [n.nativeId, n]));
  const hide = (row: ChatEntry) => {
    const notice = byId.get(row.id) ?? (row.nativeId && byNative.get(row.nativeId));
    return notice && row.kind !== "notice" ? { ...notice, id: row.id, at: row.at } : row;
  };
  const { live, native } = windows;
  return {
    ...windows,
    ...(live ? { live: { ...live, items: live.items.map(hide) } } : {}),
    ...(native ? { native: { ...native, items: native.items.map(hide) } } : {}),
  };
};

/** Keep the cursor on a busy store. Discard superseded rows on an undo, a stale
 * cursor, or a rollout replacement, even if the public session id did not change. */
const nativeBoundary = (
  view: Conversation,
  event: NativeEvent,
  request?: PageRequest,
): Conversation | undefined => {
  const current = view.native;
  if (!current) return;
  const replaced =
    event.source !== undefined && current.source !== undefined && event.source !== current.source;
  const held = current.items.length || current.before || view.latest.native?.items.length;
  if (event.invalidated && !held) return;
  if (
    event.warning &&
    !event.invalidated &&
    !event.source &&
    !event.items.length &&
    !event.before
  ) {
    const native = { ...current, warning: event.warning };
    const latest = request
      ? view.latest
      : {
          ...view.latest,
          native: { ...(view.latest.native ?? current), warning: event.warning },
        };
    return { ...view, native, latest };
  }
  const reset = replaced || event.invalidated;
  if (!reset && (request || !rewind(view, event))) return;
  const warning = event.warning ?? "Session history changed";
  const native: NativeEvent = request
    ? { type: "native", session: event.session, items: [], warning }
    : { ...event, warning };
  // A rewind can displace every live row. A separate TUI still needs a
  // native tail refresh even if Regent never sees another Driver event.
  const separate =
    view.latest.live?.driven === false ? { live: { ...view.latest.live, items: [] } } : {};
  const latest = { recorded: view.latest.recorded!, native, ...separate };
  if (reset || view.until !== undefined) return { ...latest, latest };
  const page = refresh(current, native);
  return {
    ...separate,
    recorded: view.recorded!,
    native: page?.type === "native" ? page : native,
    latest,
  };
};

export const receive = (
  view: Conversation,
  event: ChatEvent,
  request?: PageRequest,
  reading = false,
): Conversation => {
  if (event.session !== view.recorded?.session) {
    if (event.type !== "recorded" || request) return view;
    return { recorded: event, latest: { recorded: event } };
  }
  if (request) {
    if (request.session !== event.session || event.type === "live") return view;
    const current = view[event.type];
    const cursor = request[event.type];
    if (!current || cursor === undefined || current.before !== cursor) return view;
  }
  if (event.type === "native") {
    // A writer may still return the old item after the Driver withdrew it.
    const held = new Set([view.live, view.native, view.latest.live, view.latest.native]);
    for (const page of held) {
      if (page) event = retract({ native: event }, page).native;
    }
    // An older page can contain the display decision for an item on the
    // current page. Apply it before join discards the overlapping older row.
    if (request) view = retract({ ...view, latest: retract(view.latest, event) }, event);
    const replacement = nativeBoundary(view, event, request);
    if (replacement) return replacement;
  }
  if (request && event.type !== "live") {
    const current = view[event.type]!;
    const items = join(event.items, current.items);
    const end = Math.max(event.items.length, pageLimit(items));
    const page = { ...event, items: items.slice(0, end) };
    if (end === items.length) return { ...view, [event.type]: page };
    const until = Math.min(view.until ?? Infinity, items[end - 1]!.at);
    return { ...view, [event.type]: page, until };
  }
  const latest = retract({ ...view.latest, [event.type]: event }, event);
  view = retract(view, event);
  if (view.until !== undefined) return { ...view, latest };
  if (event.type === "live") return { ...view, latest, live: event };
  const page = refresh(view[event.type], event);
  // A tail append must not evict the reading anchor. Like an older-page overflow,
  // preserve the bounded reading window and expose new rows on End.
  if (reading && !page) {
    const until = Math.max(
      ...[view.recorded, view.native, view.live].flatMap(
        (part) => part?.items.map((item) => item.at) ?? [],
      ),
    );
    return { ...view, latest, until };
  }
  return { ...view, latest, [event.type]: page ?? event };
};

export const toLatest = (view: Conversation): Conversation =>
  view.until === undefined ? view : { ...view.latest, latest: view.latest };

/** Alternate keys let a reading anchor follow a streamed row onto the transcript. */
export type ConversationRow = ChatEntry & { readonly aliases?: readonly string[] };

const combine = (primary: ConversationRow, other: ConversationRow): ConversationRow => ({
  ...primary,
  aliases: [...(primary.aliases ?? []), other.id, ...(other.aliases ?? [])],
});

const truncated = "\n[… truncated]";
/** Only a flagged crop can match by prefix. Never treat the author's ellipsis as truncation. */
const prefix = (entry: ChatEntry, text: string) => {
  if (
    !entry.clipped ||
    text.length < 8192 ||
    entry.status === "streaming" ||
    entry.status === "incomplete"
  )
    return undefined;
  if (text.endsWith(truncated)) return text.slice(0, -truncated.length);
  return text.endsWith("…") ? text.slice(0, -1) : text;
};

const sameBody = (a: ChatEntry, b: ChatEntry) => {
  if (a.text === b.text) return true;
  const first = cleanText(a.text);
  const second = cleanText(b.text);
  if (first === second) return true;
  const left = prefix(a, first);
  const right = prefix(b, second);
  return (
    (left !== undefined && second.startsWith(left)) ||
    (right !== undefined && first.startsWith(right))
  );
};

const sameFinal = (entry: ChatEntry, candidate: ChatEntry) =>
  entry.startedAt !== undefined &&
  candidate.kind === "assistant" &&
  candidate.status !== "streaming" &&
  (candidate.completedAt ?? candidate.at) >= entry.startedAt - 2000 &&
  (candidate.completedAt ?? candidate.at) <= entry.at + 2000 &&
  sameBody(entry, candidate);

const sameDelivery = (entry: ChatEntry, candidate: ChatEntry) =>
  entry.deliveredAt !== undefined &&
  entry.kind === "message" &&
  candidate.kind === "user" &&
  Math.abs(candidate.at - entry.deliveredAt) <= 5000 &&
  sameBody(entry, candidate);

const liveKey = (entry: ChatEntry) =>
  entry.kind === "tool"
    ? entry.toolId === undefined
      ? undefined
      : "call:" + entry.toolId
    : entry.nativeId === undefined
      ? undefined
      : "part:" + entry.nativeId;

/** A stable native id takes priority over a nearby message with the same text.
 * Where either side lacks an id, pair complete blocks once by save time. */
const withActivity = (native: readonly ChatEntry[], activity: readonly ChatEntry[]) => {
  const positions = new Map<string, number>();
  for (const [i, item] of native.entries()) {
    const key = liveKey(item);
    if (key !== undefined) positions.set(key, i);
  }
  const reserved = new Set(activity.map(liveKey));
  const captured = new Map<number, ConversationRow>();
  const live: ConversationRow[] = [];
  for (const entry of activity.toReversed()) {
    const key = liveKey(entry);
    let index = key === undefined ? -1 : (positions.get(key) ?? -1);
    if (index < 0 && entry.kind === "assistant" && entry.status === undefined) {
      const saved = entry.completedAt ?? entry.at;
      index = native.findLastIndex(
        (row, i) =>
          !captured.has(i) &&
          row.kind === "assistant" &&
          (row.nativeId === undefined || (key === undefined && !reserved.has(liveKey(row)))) &&
          Math.abs(row.at - saved) <= 5000 &&
          sameBody(entry, row),
      );
    }
    if (index < 0 || captured.has(index)) live.push(entry);
    else {
      const row = native[index]!;
      // A withdrawn row always wins. A clipped block must not replace its complete native copy.
      const current =
        row.kind === "notice" ||
        (entry.clipped &&
          entry.kind === "assistant" &&
          (!row.clipped || row.text.length >= entry.text.length))
          ? row
          : { ...entry, at: row.at, id: row.id };
      captured.set(index, combine(current, entry));
    }
  }
  return {
    rows: native.map((item, i) => captured.get(i) ?? item),
    live: live.reverse(),
  };
};

/** Keep OpenCode parts with the same timestamp in native order. Replace a matched
 * assistant block or delivered prompt in place rather than appending a second copy. */
export const conversationRows = (view: Conversation): readonly ConversationRow[] => {
  const { records, transcript } = edges(view);
  const start = Math.max(records, transcript === Number.MAX_SAFE_INTEGER ? -1 : transcript);
  const end = view.until ?? Infinity;
  const { rows, live } = withActivity(view.native?.items ?? [], view.live?.items ?? []);
  const other = [...rows, ...live];
  // Restrict comparisons to plausible matches. An item may be clipped at different
  // boundaries by the Driver, the ledger and the native transcript.
  const byBody = new Map<string, number[]>();
  const key = (entry: ChatEntry) => {
    const head = entry.text.slice(0, 64);
    return cleanText(head) === head ? head : cleanText(entry.text).slice(0, 64);
  };
  for (const [i, row] of other.entries()) {
    if (row.kind !== "user" && row.kind !== "assistant") continue;
    const candidates = byBody.get(key(row)) ?? [];
    candidates.push(i);
    byBody.set(key(row), candidates);
  }
  // A completed live block without an id can precede its sibling already saved
  // in the transcript. Consume repeated equal replies by completion, newest first.
  if (live.length && rows.length) {
    const saved = (index: number) => other[index]!.completedAt ?? other[index]!.at;
    for (const matches of byBody.values()) {
      if (matches.length > 1) matches.sort((a, b) => saved(a) - saved(b));
    }
  }
  const recorded: ConversationRow[] = [];
  // Keep the Reply's Inbox id and receipt, plus the recorded turn's reading
  // anchor. Either half can be the last visible item at a page boundary.
  const items = view.recorded?.items ?? [];
  const replied = new Set<string>();
  for (const item of items) if (item.finalId) replied.add(item.finalId);
  for (const item of items.toReversed()) {
    if (replied.has(item.id)) continue;
    const entry = item.finalId ? { ...item, aliases: [item.finalId] } : item;
    const final = entry.kind === "assistant" || entry.finalId !== undefined;
    const candidates = byBody.get(key(entry));
    const match = final ? sameFinal : sameDelivery;
    const at = candidates?.findLastIndex((i) => match(entry, other[i]!)) ?? -1;
    if (!candidates || at < 0) {
      recorded.push(entry);
      continue;
    }
    const index = candidates.splice(at, 1)[0]!;
    const row = other[index]!;
    const body =
      entry.clipped && (!row.clipped || row.text.length > entry.text.length) ? row : entry;
    const value = final
      ? {
          ...entry,
          at: row.at < start ? entry.at : row.at,
          text: body.text,
          clipped: body.clipped ?? false,
        }
      : entry;
    other[index] = combine(value, row);
  }
  return [...recorded.reverse(), ...other]
    .filter(
      (row) =>
        (row.at >= start || row.status === "streaming" || row.status === "running") &&
        row.at <= end,
    )
    .sort((a, b) => a.at - b.at);
};
