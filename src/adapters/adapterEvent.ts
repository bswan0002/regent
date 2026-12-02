/**
 * What an Attached Thread's Adapter reports about its Harness (#9). Only pi's Adapter reports
 * so far; the Daemon translates its reports for the Turn ledger in `pi/attachedTurns.ts`.
 */
import * as Schema from "effect/Schema";
import { commandOperation } from "../engine/Operation.ts";
import { AgentCredentials } from "./agentIdentity.ts";

export const ADAPTER_EVENT = "adapter.event";

const TurnOutcome = Schema.Literals(["completed", "interrupted", "failed"]);

export const AdapterEventPayload = Schema.Struct({
  from: AgentCredentials,
  event: Schema.Union([
    Schema.Struct({ type: Schema.Literal("input"), source: Schema.String }),
    /**
     * pi is about to start a turn, whatever started it. The quiet Messages waiting join it
     * (#231): the result carries them as text, and they count as delivered.
     */
    Schema.Struct({ type: Schema.Literal("turn-starting") }),
    Schema.Struct({
      type: Schema.Literal("turn-started"),
      turnId: Schema.String,
      /** The delivery whose prompt started it. */
      deliveryId: Schema.optionalKey(Schema.String),
      /** The input's source, when input started it: `interactive` is Ben typing. */
      source: Schema.optionalKey(Schema.String),
    }),
    /** The Harness read a pushed delivery into its context. */
    Schema.Struct({ type: Schema.Literal("delivery-read"), deliveryId: Schema.String }),
    /**
     * The TUI moved to another session (pi `/new`, `/resume`, `/fork`). Sent with the previous
     * session's credentials, which the Thread still knows.
     */
    Schema.Struct({ type: Schema.Literal("session-changed"), sessionRef: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("turn-ended"),
      turnId: Schema.String,
      outcome: TurnOutcome,
      /** Who stopped an interrupted turn: Ben (Esc), or regent for an interrupt-mode Message. */
      abortedBy: Schema.optionalKey(Schema.Literals(["ben", "regent"])),
      finalText: Schema.optionalKey(Schema.String),
      /** Deliveries pushed for the turn that the Harness never read and no longer holds. */
      dropped: Schema.Array(Schema.String),
    }),
  ]),
});
export type AdapterEvent = typeof AdapterEventPayload.Type.event;

/** `joined`: the quiet Messages a `turn-starting` report took, as text for the turn's prompt. */
export const AdapterEventReport = commandOperation(ADAPTER_EVENT, {
  payload: AdapterEventPayload,
  result: Schema.NullOr(Schema.Struct({ joined: Schema.String })),
});
