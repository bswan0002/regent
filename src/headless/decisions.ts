/**
 * What the Headless module's events and read rows look like to the other deciders that commit
 * Headless's part of their work: Attach and Detach (ticket #9), the Requests module, and the
 * Turn ledger's translators. Routing and delivery of Messages is the Inbox's (`./inbox.ts`);
 * Continuations are `./continuations.ts`.
 *
 * Every helper reads read models. None writes.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { RequestedBy } from "../attach/operations.ts";
import { eventDefinition } from "../engine/Event.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import * as ReadModel from "./readModel.ts";

// Events. Each carries what its projector (in the Headless module) writes.
export const MESSAGE_QUEUED = "message.queued";
/** The Messages will never be delivered (the Requests module fails a Request's waiting ones). */
export const MessageFailed = eventDefinition("message.failed", {
  payload: Schema.Struct({ messageIds: Schema.Array(Schema.String), reason: Schema.String }),
});
export const MESSAGE_OUTCOME = "message.outcome";
export const DELIVERY_SCHEDULED = "delivery.scheduled";
export const DELIVERY_SENT_EVENT = "delivery.sent";
export const DELIVERY_FAILED_EVENT = "delivery.failed";
export const DELIVERY_CANCELLED = "delivery.cancelled";
/** A process holds the Thread's Lease: a Headless one, or an Attach's TUI. */
export const LeaseAcquired = eventDefinition("lease.acquired", {
  payload: Schema.Struct({
    holderKind: Schema.Literals(["headless", "attached"]),
    generation: Schema.String,
    pid: Schema.Number,
    processStart: Schema.String,
    tokenHash: Schema.NullOr(Schema.String),
  }),
});
/** The holder of `generation`'s Lease is gone. `leftAt`: when it was last seen, if not now. */
export const LeaseReleased = eventDefinition("lease.released", {
  payload: Schema.Struct({
    generation: Schema.String,
    detail: Schema.String,
    leftAt: Schema.optionalKey(Schema.Number),
  }),
});
/** The Thread's session is now `sessionRef`; `previous`, if any, is superseded. */
export const SessionChanged = eventDefinition("session.changed", {
  payload: Schema.Struct({ sessionRef: Schema.String, previous: Schema.NullOr(Schema.String) }),
});
/** Ben's word, or a process that opened it, ends the hold on a lost session (#14). */
export const SESSION_RELEASED = "session.released";
/** The Thread's Claude session ended for `/clear`: the next `SessionStart` is its new one. */
export const SessionEnding = eventDefinition("session.ending", {
  payload: Schema.Struct({ sessionRef: Schema.String, generation: Schema.String }),
});
/** The SDK's result checked the turn the hooks recorded (`../claude/turns.ts`). */
export const TurnChecked = eventDefinition("turn.checked", {
  payload: Schema.Struct({ turnId: Schema.String }),
});
export const SubagentStarted = eventDefinition("subagent.started", {
  payload: Schema.Struct({ agentId: Schema.String, agentType: Schema.String }),
});
export const SubagentEnded = eventDefinition("subagent.ended", {
  payload: Schema.Struct({ agentId: Schema.String }),
});
/** Ben stopped the Thread's turn: its Inbox waits until he next speaks to it (amendment 11). */
export const INBOX_HELD = "inbox.held";
export const INBOX_RELEASED = "inbox.released";
/** An automatic Continuation after a lost process, which the crash-loop cap counts. */
export const CONTINUATION_COUNTED = "continuation.counted";
/** `regent daemon stop` cut the Thread's turn: the next start continues it, free. */
export const RESUME_PLANNED = "resume.planned";
/** The next start took the planned resume. */
export const RESUME_TAKEN = "resume.taken";

/**
 * Why a Thread's Inbox is held until Ben next speaks to it: Ben stopped its turn, it hit the
 * crash-loop cap, or `regent stop` or `regent_stop` stopped it (#50), as `inbox_holds` records;
 * or, never recorded, its directory outside any Project is missing (#242, `inbox.ts`).
 */
export type InboxHoldReason = "ben-stopped" | "crash-loop" | "stopped" | "directory-missing";

/** Why regent continues a Thread by itself. Only `daemon-stop` is planned, and free. */
export type ResumeCause = "daemon-crash" | "process-exit" | "daemon-stop";

/** The Headless process has exited for an Attach: the yield reports it to the Attach module. */
export const ATTACH_HANDED_OFF = "attach.handed-off";
/**
 * A shared Attach (Codex, ADR-0012): the Headless process runs, and serves the TUI at its
 * endpoint. The serve effect reports it to the Attach module.
 */
export const ATTACH_SERVED = "attach.served";
/** An Attach is given up before its TUI ran, or after it was seen gone: it Detaches. */
export const ATTACH_ABORT = "attach.abort";
/** Starts the Thread's Headless process if none runs, for a TUI to join (Codex, #60). */
export const HEADLESS_SERVE_EFFECT = "headless.serve";
/** The TUI that shared the Thread's Headless process left it (Codex, #60). */
export const HEADLESS_TUI_LEFT_EFFECT = "headless.tui-left";

export const HEADLESS_DELIVER_EFFECT = "headless.deliver";
export const HEADLESS_STEER_EFFECT = "headless.steer";
export const HEADLESS_INTERRUPT_EFFECT = "headless.interrupt";

/** The sender of a Continuation: regent itself, neither Ben nor a Thread. */
export const REGENT_SENDER = "regent";

/**
 * What a send did at once (amendment 3 of #1). `steer-requested` and `interrupt-requested` are
 * asks the Harness has not answered yet. `held`: the recipient's Wake budget is spent, so the
 * Message waits in its Inbox until Ben speaks to it (ticket #7). Changes after that are recorded
 * on the Message as a `MessageOutcome`.
 */
export type SendOutcome = "woke" | "queued" | "held" | "steer-requested" | "interrupt-requested";

/**
 * A Message's outcome as it stands. `steered`: the Harness read it into the running turn.
 * `interrupted`: the running turn was stopped for it, and it goes out next. A steer that is
 * declined, unread, or late becomes `queued` (amendment 3).
 */
export type MessageOutcome = SendOutcome | "steered" | "interrupted";

export interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
  readonly model: string | null;
  /** Where the Thread runs: its Workspace, or the directory of one outside any Project. */
  readonly cwd: string;
  readonly session_ref: string | null;
  readonly archived_at: number | null;
  readonly session_ending: string | null;
  readonly session_ending_generation: string | null;
  readonly session_held: string | null;
  readonly session_released: string | null;
  readonly session_seed: string | null;
  /** What the next delivered prompt opens with: who stopped the Thread, and why (#50). */
  readonly pending_note: string | null;
  /** When regent's Lease on the current session was last released. */
  readonly session_left_at: number | null;
  /** The Role the Thread was created from; null before Roles (#47). */
  readonly role: string | null;
  readonly role_instructions: string | null;
  /** The Role's Layout command, a JSON argv, which Attach runs instead of the Project's. */
  readonly layout: string | null;
}

/** An Attach in progress or in place (ticket #9). The row goes when the Thread Detaches. */
export interface AttachmentRow {
  readonly thread_id: string;
  readonly attach_id: string;
  /**
   * `handoff`: the Headless process is being stopped. `opening`: the Layout is opening the TUI.
   * `running`: the attached-run wrapper started the TUI.
   */
  readonly status: "handoff" | "opening" | "running";
  /** The turn Attach cut off, which the Adapter continues once it connects. */
  readonly cut_turn_id: string | null;
  readonly continued: number;
  /** The Rex block the TUI runs in, once the wrapper reports it. */
  readonly block: string | null;
  /** The live Adapter's connection id, while one is registered. */
  readonly adapter: string | null;
  readonly created_at: number;
  /**
   * 1: the TUI joins the running Headless process (Codex, ADR-0012). The Thread stays Headless
   * for delivery and its Lease, so `attachment` leaves such a row out; `anyAttachment` has it.
   */
  readonly shared: number;
  /** A shared Attach's endpoint, once the Headless process serves it. */
  readonly endpoint: string | null;
  /** A shared Attach's wrapper token hash, and its TUI's pid and start time. */
  readonly token_hash: string | null;
  readonly pid: number | null;
  readonly process_start: string | null;
  readonly requested_by: RequestedBy;
  /** The Rex block the Attach was asked from. */
  readonly origin: string | null;
  readonly focus: number;
  /** 1: `regent attach --here` runs the TUI, so no Layout opens. */
  readonly here: number;
  /** The Hook that asked for the Attach, as a JSON principal, so its depth carries on. */
  readonly hook: string | null;
  /** Who asked `regent detach` to close the TUI, once one has. */
  readonly closing_by: RequestedBy | null;
  /** The Hook that asked to close it, as a JSON principal. */
  readonly closing_hook: string | null;
}

export const make = (sql: SqlClient.SqlClient) => {
  const readModel = ReadModel.make(sql);

  const threadById = (threadId: string) =>
    sql<ThreadRow>`
        SELECT thread_id, project, name, harness, model, cwd, session_ref, archived_at,
          session_ending, session_ending_generation, session_held, session_released, session_seed,
          session_left_at, role, role_instructions, layout, pending_note
        FROM threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]));

  /**
   * The Thread's Attach that took its session from Headless. A shared one (Codex) leaves the
   * Thread Headless, so it is not here.
   */
  const attachment = (threadId: string) =>
    sql<AttachmentRow>`
      SELECT * FROM attachments WHERE thread_id = ${threadId} AND shared = 0
    `.pipe(Effect.map((rows) => rows[0]));

  /** The Thread's Attach, shared or not. */
  const anyAttachment = (threadId: string) =>
    sql<AttachmentRow>`SELECT * FROM attachments WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  /** Whether any Message has reached the Thread yet: until one has, its Role block is still due. */
  const anyDelivered = (threadId: string) =>
    sql`
      SELECT 1 FROM messages WHERE thread_id = ${threadId} AND status = 'delivered' LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  return { readModel, threadById, attachment, anyAttachment, anyDelivered };
};

export type Decisions = ReturnType<typeof make>;
