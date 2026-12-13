import type { Conversation } from "./conversation.ts";
import type { ChatEntry, Receipt, RecordedEvent } from "./operations.ts";

/** Use the same status and native echo rules for an initial row and a later change. */
export const deliveryFields = (
  update: Omit<Extract<Receipt, { status: string }>, "id">,
  bare: boolean,
): Pick<ChatEntry, "status" | "deliveredAt" | "pendingDelivery"> => ({
  status: update.repeat ? update.status + " · possible repeat" : update.status,
  ...(update.status !== "delivered" && update.status !== "failed"
    ? { pendingDelivery: bare ? "bare" : "wrapped" }
    : {}),
  ...(bare && update.deliveredAt !== null ? { deliveredAt: update.deliveredAt } : {}),
});

/** The tail itself is authoritative. A detached reading window may also hold
 * its own older version of a row still in that tail. */
export const receiptIds = (view: Conversation): string[] => {
  const page = view.recorded;
  if (!page || page === view.latest.recorded) return [];
  const fresh = new Set(
    view.until === undefined ? view.latest.recorded?.items.map((row) => row.id) : [],
  );
  return page.items
    .filter((row) => (row.pendingDelivery || row.unread) && !fresh.has(row.id))
    .map((row) => row.id);
};

export const applyReceipts = (view: Conversation, changes: readonly Receipt[]): Conversation => {
  if (!changes.length || !view.recorded) return view;
  const byId = new Map(changes.map((row) => [row.id, row]));
  const patch = (page: RecordedEvent): RecordedEvent => {
    let changed = false;
    const items = page.items.map((item) => {
      const update = byId.get(item.id);
      if (!update) return item;
      if ("read" in update) {
        if (!item.unread) return item;
        const { unread: _, ...seen } = item;
        changed = true;
        return seen;
      }
      if (!item.pendingDelivery) return item;
      const delivery = deliveryFields(update, item.pendingDelivery === "bare");
      if (item.status === delivery.status) return item;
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
