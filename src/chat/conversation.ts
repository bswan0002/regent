/**
 * The conversation belongs to one visit. The wire carries replaceable windows, never
 * unacknowledged token deltas. Earlier pages extend those windows at the opposite end.
 * As with t3code's threadSnapshotBody, the cursor advances only with the page it describes.
 */
import { combine, type ConversationRow, pairRows, withActivity } from "./reconcile.ts";
export type { ConversationRow } from "./reconcile.ts";
import { MAX_RECORDED_ROWS } from "./operations.ts";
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
  /** Previously paired legacy offsets still present in either window. */
  readonly legacyKeys?: ReadonlyMap<string, string>;
  /** Newer rows fell out of the reading window. End returns to latest. */
  readonly until?: number;
}

export const emptyConversation: Conversation = { latest: {} };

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
    if (i >= MAX_RECORDED_ROWS || size > MAX_CHARS || lines > MAX_BREAKS) return i;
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

const changedSource = (current: NativeEvent | undefined, event: NativeEvent) =>
  current?.source !== undefined && event.source !== undefined && current.source !== event.source;

/** Decisions follow identity across all three projections, including pages
 * detached from the tail. Don't infer withdrawal from matching prose. Only
 * an existing one-to-one link can name a final that lacks its own item id. */
const respectWithdrawals = (view: Conversation, incoming: ChatEvent) => {
  const replaced = incoming.type === "native" && changedSource(view.native, incoming);
  const notices = new Map<string, ChatEntry>();
  const aliases = new Map<string, ChatEntry>();
  const inspect = (page: ChatEvent | undefined) => {
    if (!page) return;
    for (const row of page.items) {
      if (row.kind !== "notice" || ((page.type === "recorded" || replaced) && !row.nativeId))
        continue;
      if (row.nativeId) notices.set(row.nativeId, row);
      aliases.set(row.id, row);
    }
  };
  for (const page of new Set([
    view.native,
    view.live,
    view.recorded,
    view.latest.native,
    view.latest.live,
    view.latest.recorded,
    incoming,
  ]))
    inspect(page);
  if (!aliases.size) return { view, event: incoming };
  for (const [id, key] of replaced ? [] : (view.legacyKeys ?? [])) {
    const notice = notices.get(key) ?? aliases.get(id);
    if (!notice) continue;
    const decision = notice.nativeId ? notice : { ...notice, nativeId: key };
    aliases.set(id, decision);
    notices.set(key, decision);
  }
  const identify = (windows: Windows) => {
    const { entries, other, linked } = pairRows(
      windows.recorded?.items ?? [],
      windows.native?.items ?? [],
      windows.live?.items ?? [],
    );
    const mark = (row: ConversationRow, final?: ChatEntry) => {
      // Either end of a one-to-one link may be the only one with an item
      // id. A legacy decision can name only its previous file offset.
      const key = row.nativeId ?? final?.nativeId;
      const ids = [row.id, ...(row.aliases ?? [])];
      if (final) ids.push(final.finalId ?? final.id);
      const decision = (key && notices.get(key)) || ids.map((id) => aliases.get(id)).find(Boolean);
      if (!decision) return;
      const linkedNotice = key && !decision.nativeId ? { ...decision, nativeId: key } : decision;
      if (key) notices.set(key, linkedNotice);
      for (const id of ids) aliases.set(id, linkedNotice);
    };
    for (const row of other) if (row.aliases) mark(row);
    for (const item of entries) {
      if (item.kind !== "assistant" && !item.finalId) continue;
      const i = linked.get(item.id);
      if (i !== undefined) mark(other[i]!, item);
    }
  };
  if (!replaced && incoming.items.some((item) => item.kind === "notice" && aliases.has(item.id))) {
    identify(view);
    if (view.until !== undefined) identify(view.latest);
  }

  const redact = <T extends ChatEvent>(page: T): T => {
    const decision = (row: ChatEntry) => {
      // File offsets can be reused after replacing the rollout in the same session.
      if (replaced && !row.nativeId) return undefined;
      if (row.kind === "assistant")
        return row.nativeId ? notices.get(row.nativeId) : aliases.get(row.id);
      if (row.kind === "notice" && !row.nativeId) {
        const linked = aliases.get(row.id);
        if (linked?.nativeId) return linked;
      }
      return undefined;
    };
    if (!page.items.some(decision)) return page;
    return {
      ...page,
      items: page.items.map((row) => {
        const notice = decision(row);
        return notice ? { ...notice, id: row.id, at: row.at } : row;
      }),
    };
  };
  const apply = <T extends Windows>(windows: T): T => ({
    ...windows,
    ...(windows.live ? { live: redact(windows.live) } : {}),
    ...(windows.native ? { native: redact(windows.native) } : {}),
    ...(windows.recorded ? { recorded: redact(windows.recorded) } : {}),
  });
  return { view: { ...apply(view), latest: apply(view.latest) }, event: redact(incoming) };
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
  const replaced = changedSource(current, event);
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

const advance = (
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
  ({ view, event } = respectWithdrawals(view, event));
  if (event.type === "native") {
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
  const latest = { ...view.latest, [event.type]: event };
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

/** A new turn can evict the only Driver copy of a commentary block.
 * Retain its established link just as long as we retain the unkeyed row.
 * Remember identity only, never text or proof that it is safe to display. */
export const receive = (
  view: Conversation,
  event: ChatEvent,
  request?: PageRequest,
  reading = false,
): Conversation => {
  const next = advance(view, event, request, reading);
  if (next === view || event.type === "recorded") return next;
  const links = new Map<string, string>();
  const remember = (windows: Windows) => {
    const native = windows.native?.items;
    if (!native) return;
    const unkeyed = new Set<string>();
    for (const row of native) {
      if (row.kind !== "assistant" || row.nativeId) continue;
      const key = next.legacyKeys?.get(row.id);
      if (key) links.set(row.id, key);
      else unkeyed.add(row.id);
    }
    const live = windows.live?.items;
    if (
      !unkeyed.size ||
      !live?.some((row) => row.kind === "assistant" && row.nativeId && !row.status)
    )
      return;
    for (const row of withActivity(native, live).rows) {
      if (row.nativeId && unkeyed.has(row.id)) links.set(row.id, row.nativeId);
    }
  };
  remember(next);
  if (next.until !== undefined) remember(next.latest);
  if (links.size) return { ...next, legacyKeys: links };
  if (!next.legacyKeys) return next;
  const { legacyKeys: _, ...rest } = next;
  return rest;
};

export const toLatest = (view: Conversation): Conversation =>
  view.until === undefined
    ? view
    : {
        ...view.latest,
        latest: view.latest,
        ...(view.legacyKeys ? { legacyKeys: view.legacyKeys } : {}),
      };

/** Keep OpenCode parts with a shared timestamp in native order. The displayed
 * entry owns the Inbox receipt. Its aliases tie together all reading anchors. */
export const conversationRows = (view: Conversation): readonly ConversationRow[] => {
  const { records, transcript } = edges(view);
  const start = Math.max(records, transcript === Number.MAX_SAFE_INTEGER ? -1 : transcript);
  const end = view.until ?? Infinity;
  const items = view.recorded?.items ?? [];
  const activity = view.live?.items ?? [];
  const native = view.native?.items ?? [];
  // Verify replayed blocks *before* merging. A native row with only a legacy
  // offset remains readable on its own. A receipt also stands on its own.
  const pending = new Set<string>();
  const loaded = new Set(
    native.filter((item) => item.kind === "assistant").map((item) => item.nativeId),
  );
  const partial = !view.native || view.native.before || view.native.warning;
  for (const row of items)
    if (
      row.kind === "assistant" &&
      row.nativeId &&
      !loaded.has(row.nativeId) &&
      (partial || row.requiresNative)
    )
      pending.add(row.nativeId);
  for (const row of activity)
    if (row.requiresNative && row.nativeId && !loaded.has(row.nativeId)) pending.add(row.nativeId);
  const confirmed = (row: ChatEntry) =>
    row.kind !== "assistant" || !row.nativeId || !pending.has(row.nativeId);
  const { entries, other, linked } = pairRows(
    pending.size ? items.filter(confirmed) : items,
    native,
    pending.size ? activity.filter(confirmed) : activity,
  );
  const recorded: ConversationRow[] = [];
  for (const item of entries) {
    const entry = item.finalId ? { ...item, aliases: [item.finalId] } : item;
    const index = linked.get(item.id);
    if (index === undefined) {
      recorded.push(entry);
      continue;
    }
    const row = other[index]!;
    const body =
      entry.clipped && (!row.clipped || row.text.length > entry.text.length) ? row : entry;
    const value =
      entry.kind === "message"
        ? entry
        : {
            ...entry,
            at: row.at < start ? entry.at : row.at,
            text: body.text,
            clipped: body.clipped ?? false,
          };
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
