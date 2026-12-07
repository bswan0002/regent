/**
 * Attach's events that more than the attach module emits, and the attach as a hook is told of it.
 * Their projectors are the attach module's. Like `phase.ts`, it imports nothing from the headless
 * or threads modules, so the phase module can plan an attach's end (#608) from here.
 */
import * as Schema from "effect/Schema";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import { HookPrincipal, type NewEvent } from "../engine/Module.ts";
import { EndedAttach, type HookAttach, RequestedBy } from "./operations.ts";
import type { AttachmentRow } from "./phase.ts";

/** The attach is over: the Thread is headless again. */
export const AttachEnded = eventDefinition("attach.ended", {
  payload: Schema.Struct({ detail: Schema.String, attach: EndedAttach }),
});
/**
 * `regent detach`, an archive (#513), or the watch that saw the TUI's Rex block closed (#755)
 * asked the wrapper to close the TUI.
 */
export const AttachClosing = eventDefinition("attach.closing", {
  payload: Schema.Struct({ requestedBy: RequestedBy, hook: Schema.optionalKey(HookPrincipal) }),
});

/**
 * Rex could not say whether an attached TUI's block is open (#755), so a close in the Rex app goes
 * unseen until the TUI's own exit. The watch records the first such failure and goes on.
 */
export const AttachWatchFailed = eventDefinition("attach.watch-failed", {
  payload: Schema.Struct({ detail: Schema.String }),
});

const PrincipalJson = Schema.fromJsonString(HookPrincipal);
/** A hook principal as an attachment row stores it. */
export const encodePrincipal = Schema.encodeSync(PrincipalJson);
const decodePrincipal = Schema.decodeUnknownSync(PrincipalJson);
export const principalOf = (stored: string | null): HookPrincipal | undefined =>
  stored === null ? undefined : decodePrincipal(stored);

/** The attach as a mode hook is told of it. */
export const attachViewOf = (row: AttachmentRow): HookAttach => ({
  id: row.attach_id,
  requestedBy: row.requested_by,
  origin: row.origin,
  block: row.block,
});

/** The event that ends `row`'s attach, saying which attach it was and who closed it. */
export const attachEnded = (row: AttachmentRow, detail: string): NewEvent => {
  const hook = principalOf(row.closing_hook);
  return newEvent(AttachEnded, {
    detail,
    attach: {
      ...attachViewOf(row),
      ran: row.status === "running",
      detachedBy: row.closing_by,
      ...(hook === undefined ? {} : { hook }),
    },
  });
};
