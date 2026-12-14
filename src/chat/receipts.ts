import type { Conversation } from "./conversation.ts";
import type { ChatEntry, Receipt, ReceiptKey, RecordedEvent } from "./operations.ts";

/** Use the same status and native echo rules for an initial row and a later change. */
export const deliveryFields = (
  update: Omit<Extract<Receipt, { status: string }>, "row">,
  bare: boolean,
): Pick<ChatEntry, "status" | "deliveredAt" | "pendingDelivery" | "inputId"> => ({
  status: update.repeat ? update.status + " · possible repeat" : update.status,
  ...(update.status !== "delivered" && update.status !== "failed"
    ? { pendingDelivery: bare ? "bare" : "wrapped" }
    : {}),
  ...(bare && update.deliveredAt !== null ? { deliveredAt: update.deliveredAt } : {}),
  ...(update.inputId === undefined ? {} : { inputId: update.inputId }),
});

/** The ids of native prompts in the window that no Message in it has, in one comparable string. */
export const unclaimedInputs = ({ recorded, native }: Conversation): string => {
  const claimed = new Set(recorded?.items.map((row) => row.inputId));
  const ids = new Set<string>();
  for (const { kind, inputId } of native?.items ?? [])
    if (kind === "user" && inputId !== undefined && !claimed.has(inputId)) ids.add(inputId);
  return [...ids].join("\n");
};

/** Evidence can name a Message's prompt after its delivery settled (ADR-0028). */
const settledUnnamed = ({ kind, pendingDelivery, inputId }: ChatEntry) =>
  kind === "message" && !pendingDelivery && inputId === undefined;

/** The tail itself is authoritative. A detached reading window may also hold
 * its own older version of a row still in that tail. */
export const receiptKeys = (view: Conversation): ReceiptKey[] => {
  const page = view.recorded;
  if (!page || page === view.latest.recorded) return [];
  const fresh = new Set(
    view.until === undefined ? view.latest.recorded?.items.map((row) => row.id) : [],
  );
  // Only a prompt that still lacks its Message gives a settled one something to wait for.
  const unclaimed = unclaimedInputs(view) !== "";
  const keys: ReceiptKey[] = [];
  for (const row of page.items) {
    const { id, kind, receiptRow, unread, pendingDelivery } = row;
    if (!(unread || pendingDelivery || (unclaimed && settledUnnamed(row)))) continue;
    if (receiptRow === undefined || fresh.has(id)) continue;
    if (kind === "message" || kind === "reply") keys.push({ kind, row: receiptRow });
  }
  return keys;
};

export const applyReceipts = (
  view: Conversation,
  changes: readonly Receipt[],
  local: readonly string[] = [],
): Conversation => {
  if ((!changes.length && !local.length) || !view.recorded) return view;
  const read = new Set<number>();
  const delivered = new Map<number, Extract<Receipt, { status: string }>>();
  for (const change of changes) {
    if ("read" in change) read.add(change.row);
    else delivered.set(change.row, change);
  }
  const patch = (page: RecordedEvent): RecordedEvent => {
    let changed = false;
    const items = page.items.map((item) => {
      if (
        item.unread &&
        (local.includes(item.unread) ||
          (item.receiptRow !== undefined && read.has(item.receiptRow)))
      ) {
        const { unread: _, ...seen } = item;
        changed = true;
        return seen;
      }
      if (item.receiptRow === undefined || !(item.pendingDelivery || settledUnnamed(item)))
        return item;
      const update = delivered.get(item.receiptRow);
      if (!update) return item;
      // Only a bare Message keeps its delivery time once it settles.
      const bare = item.pendingDelivery === "bare" || item.deliveredAt !== undefined;
      const delivery = deliveryFields(update, bare);
      if (item.status === delivery.status && item.inputId === delivery.inputId) return item;
      changed = true;
      const { pendingDelivery: _, ...rest } = item;
      return { ...rest, ...delivery };
    });
    return changed ? { ...page, items } : page;
  };
  const recorded = patch(view.recorded);
  const tail = view.latest.recorded;
  const latest = tail === view.recorded ? recorded : tail && patch(tail);
  if (recorded === view.recorded && latest === tail) return view;
  return { ...view, recorded, latest: latest ? { ...view.latest, recorded: latest } : view.latest };
};
