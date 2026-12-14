import { cleanText } from "../harness/historyPage.ts";
import { deliveredBody, inlineMentions } from "../headless/mentions.ts";
import type { ChatEntry } from "./operations.ts";

/** Alternate keys let a reading anchor follow a streamed row onto the transcript. */
export type ConversationRow = ChatEntry & { readonly aliases?: readonly string[] };

export const combine = (primary: ConversationRow, other: ConversationRow): ConversationRow => ({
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
  (candidate.completedAt ?? candidate.at) >= entry.startedAt - 2000 &&
  (candidate.completedAt ?? candidate.at) <= entry.at + 2000 &&
  sameBody(entry, candidate);

/** A Message's native echo holds its mentions as the harness got them. A clipped one ends early. */
const asDelivered = (entry: ChatEntry): ChatEntry =>
  entry.mentions
    ? {
        ...entry,
        text: (entry.clipped ? inlineMentions : deliveredBody)(entry.text, entry.mentions),
      }
    : entry;

const sameDelivery = (entry: ChatEntry, candidate: ChatEntry) =>
  entry.deliveredAt !== undefined &&
  // Two ids that did not pair belong to different prompts, however alike.
  (entry.inputId === undefined || candidate.inputId === undefined) &&
  entry.kind === "message" &&
  candidate.kind === "user" &&
  // What a person typed into the TUI is never the echo of a delivery.
  candidate.author === undefined &&
  Math.abs(candidate.at - entry.deliveredAt) <= 5000 &&
  sameBody(asDelivered(entry), candidate);

const liveKey = (entry: ChatEntry) =>
  entry.kind === "tool"
    ? entry.toolId === undefined
      ? undefined
      : "call:" + entry.toolId
    : entry.nativeId === undefined
      ? undefined
      : "part:" + entry.nativeId;

const differentTurns = (a: ChatEntry, b: ChatEntry) =>
  a.turnId !== undefined && b.turnId !== undefined && a.turnId !== b.turnId;

/** A stable native id takes priority over a nearby message with the same text.
 * Where either side lacks an id, pair complete blocks once by save time. */
export const withActivity = (native: readonly ChatEntry[], activity: readonly ChatEntry[]) => {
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
    if (index >= 0 && differentTurns(entry, native[index]!)) index = -1;
    if (index < 0 && entry.kind === "assistant" && entry.status === undefined) {
      const saved = entry.completedAt ?? entry.at;
      index = native.findLastIndex(
        (row, i) =>
          !captured.has(i) &&
          row.kind === "assistant" &&
          !differentTurns(entry, row) &&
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
          : entry;
      const nativeId = row.nativeId ?? entry.nativeId;
      const turnId = row.turnId ?? entry.turnId;
      captured.set(
        index,
        combine(
          {
            ...current,
            at: row.at,
            id: row.id,
            ...(nativeId ? { nativeId } : {}),
            ...(turnId ? { turnId } : {}),
          },
          entry,
        ),
      );
    }
  }
  return {
    rows: native.map((item, i) => captured.get(i) ?? item),
    live: live.reverse(),
  };
};

/** Match the wire's three sources before choosing a timestamp, receipt or anchor.
 * A provider item identifies one block. A prompt can have several, so still
 * require its body. Reserve both sorts of matches before trying the clock. */
export const pairRows = (
  ledger: readonly ChatEntry[],
  native: readonly ChatEntry[],
  activity: readonly ChatEntry[],
) => {
  const { rows, live } = withActivity(native, activity);
  const other: ConversationRow[] = [];
  const notices = new Map<string, number>();
  for (const row of [...rows, ...live]) {
    // A keyed withdrawal can replace a keyless alias on another page.
    // Keep one unavailable row with both anchors.
    if (row.kind === "notice" && row.nativeId) {
      const index = notices.get(row.nativeId);
      if (index !== undefined) {
        other[index] = combine(other[index]!, row);
        continue;
      }
      notices.set(row.nativeId, other.length);
    }
    other.push(row);
  }
  const byBody = new Map<string, number[]>();
  const byItem = new Map<string, number>();
  const key = (entry: ChatEntry) => {
    const head = entry.text.slice(0, 64);
    return cleanText(head) === head ? head : cleanText(entry.text).slice(0, 64);
  };
  for (const [i, row] of other.entries()) {
    if (row.nativeId && (row.kind === "assistant" || row.kind === "notice"))
      byItem.set(row.nativeId, i);
    if (row.kind !== "user" && row.kind !== "assistant") continue;
    const candidates = byBody.get(key(row)) ?? [];
    candidates.push(i);
    byBody.set(key(row), candidates);
  }
  if (live.length && rows.length) {
    const saved = (index: number) => other[index]!.completedAt ?? other[index]!.at;
    for (const matches of byBody.values()) {
      if (matches.length > 1) matches.sort((a, b) => saved(a) - saved(b));
    }
  }

  // An implicit Reply has the turn's keys even when it crosses a page boundary.
  const replied = new Set<string>();
  for (const item of ledger) if (item.finalId) replied.add(item.finalId);
  const entries = ledger.filter((e) => !replied.has(e.id)).reverse();
  const linked = new Map<string, number>();
  const used = new Set<number>();
  const claim = (id: string, i: number) => {
    linked.set(id, i);
    used.add(i);
  };
  // A prompt's own id says which Message it is, whatever the harness made of the text (#900).
  const byInput = new Map<string, number[]>();
  for (const [i, row] of other.entries()) {
    if (row.kind !== "user" || !row.inputId) continue;
    byInput.set(row.inputId, [...(byInput.get(row.inputId) ?? []), i]);
  }
  for (const entry of entries) {
    if (entry.kind !== "message" || !entry.inputId) continue;
    const matches = byInput.get(entry.inputId);
    if (matches?.length === 1 && !used.has(matches[0]!)) claim(entry.id, matches[0]!);
  }
  for (const entry of entries) {
    if (!entry.nativeId) continue;
    const i = byItem.get(entry.nativeId);
    if (i === undefined || used.has(i)) continue;
    const row = other[i]!;
    if (differentTurns(entry, row)) continue;
    // A human receipt is independent of the provider's display decision.
    if (
      row.kind === "notice"
        ? entry.kind === "notice"
        : row.status !== "streaming" &&
          (entry.kind === "assistant" || (entry.finalId && sameBody(entry, row)))
    )
      claim(entry.id, i);
  }
  /**
   * The entry that text and time give a Message without an id: the nearest one, whose own nearest
   * Message it is. A tie is settled only where each alike Message has an entry of its own:
   * otherwise a guess would hide a Message's echo, or a prompt typed into the harness.
   */
  const nearestEcho = (entry: ChatEntry, alike: readonly number[]) => {
    const away = (message: ChatEntry, i: number) =>
      Math.abs(other[i]!.at - (message.deliveredAt ?? 0));
    const free = alike.filter((i) => !used.has(i) && sameDelivery(entry, other[i]!));
    const near = Math.min(...free.map((i) => away(entry, i)));
    const rows = free.filter((i) => away(entry, i) === near);
    const found = rows.at(-1);
    if (found === undefined) return undefined;
    const rivals = entries.filter(
      (rival) =>
        !linked.has(rival.id) && sameDelivery(rival, other[found]!) && away(rival, found) <= near,
    );
    if (rivals.some((rival) => away(rival, found) < near)) return undefined;
    return rows.length === rivals.length ? found : undefined;
  };
  for (const exact of [true, false]) {
    for (const entry of entries) {
      if (linked.has(entry.id) || (exact && !entry.turnId)) continue;
      const final = entry.kind === "assistant" || entry.finalId !== undefined;
      if (!final && entry.kind !== "message") continue;
      const alike = byBody.get(key(final ? entry : asDelivered(entry))) ?? [];
      if (!final) {
        const echo = nearestEcho(entry, alike);
        if (echo !== undefined) claim(entry.id, echo);
        continue;
      }
      const index = alike.findLast((i) => {
        if (used.has(i)) return false;
        const candidate = other[i]!;
        if (candidate.kind !== "assistant" || candidate.status === "streaming") return false;
        if (entry.nativeId && candidate.nativeId) return false;
        if (entry.turnId && candidate.turnId)
          return exact && entry.turnId === candidate.turnId && sameBody(entry, candidate);
        return !exact && sameFinal(entry, candidate);
      });
      if (index !== undefined) claim(entry.id, index);
    }
  }
  return { entries, other, linked };
};
