/**
 * What an attached Thread's adapter reports about its harness (#9). Only pi's adapter reports
 * so far; the daemon translates its reports for the Turn ledger in `pi/attachedTurns.ts`.
 */
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { commandOperation } from "../engine/Operation.ts";
import { AgentCredentials } from "./agentIdentity.ts";

export const ADAPTER_EVENT = "adapter.event";

const TurnOutcome = Schema.Literals(["completed", "interrupted", "failed"]);

/**
 * Who stopped an interrupted turn: the user (Esc), or regent for an interrupt-mode Message. An
 * adapter from before #477 names the user `ben`, which still reads as `human`.
 */
const AbortedBy = Schema.Literals(["human", "regent", "ben"]).pipe(
  Schema.decodeTo(
    Schema.Literals(["human", "regent"]),
    SchemaTransformation.transform({
      decode: (by) => (by === "ben" ? "human" : by),
      encode: (by) => by,
    }),
  ),
);

export const AdapterEventPayload = Schema.Struct({
  from: AgentCredentials,
  event: Schema.Union([
    Schema.Struct({ type: Schema.Literal("input"), source: Schema.String }),
    /**
     * pi is about to start a turn, whatever started it. The result carries what joins it, as
     * text, which counts as given (`Inbox.joinPrompt`, #231).
     */
    Schema.Struct({
      type: Schema.Literal("turn-starting"),
      /** The delivery whose prompt starts it. */
      deliveryId: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({
      type: Schema.Literal("turn-started"),
      turnId: Schema.String,
      /** The delivery whose prompt started it. */
      deliveryId: Schema.optionalKey(Schema.String),
      /** The input's source, when input started it: `interactive` is the user typing. */
      source: Schema.optionalKey(Schema.String),
    }),
    /** The harness read a pushed delivery into its context. */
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
      abortedBy: Schema.optionalKey(AbortedBy),
      finalText: Schema.optionalKey(Schema.String),
      /** Deliveries pushed for the turn that the harness never read and no longer holds. */
      dropped: Schema.Array(Schema.String),
    }),
  ]),
});
export type AdapterEvent = typeof AdapterEventPayload.Type.event;

/** `joined`: what a `turn-starting` report took (`Inbox.joinPrompt`), as text for the turn's prompt. */
export const AdapterEventReport = commandOperation(ADAPTER_EVENT, {
  payload: AdapterEventPayload,
  result: Schema.NullOr(Schema.Struct({ joined: Schema.String })),
});
