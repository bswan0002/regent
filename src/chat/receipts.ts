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

/** The tail itself is authoritative. A detached reading window may also hold
 * its own older version of a row still in that tail. */
export const receiptKeys = (view: Conversation): ReceiptKey[] => {
  const page = view.recorded;
  if (!page || page === view.latest.recorded) return [];
  const fresh = new Set(
    view.until === undefined ? view.latest.recorded?.items.map((row) => row.id) : [],
  );
  const keys: ReceiptKey[] = [];
  for (const { id, kind, receiptRow, unread, pendingDelivery } of page.items) {
    if (!(unread || pendingDelivery) || receiptRow === undefined || fresh.has(id)) continue;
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
      if (!item.pendingDelivery || item.receiptRow === undefined) return item;
      const update = delivered.get(item.receiptRow);
      if (!update) return item;
      const delivery = deliveryFields(update, item.pendingDelivery === "bare");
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
