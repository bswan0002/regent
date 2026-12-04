/**
 * An operation the daemon serves: its name, payload or input Schema, result or event Schema, and
 * for a command whether only the user may send it (ADR-0008, #99 amendment). A result or event Schema's
 * decoded and encoded forms are the same type, so a client can check a stored result without
 * rewriting it.
 */
import * as Schema from "effect/Schema";

/** A Schema whose value is its own JSON form, with no services. */
export type Wire<A> = Schema.Codec<A, A, never, never>;
type AnyPayload = Schema.Codec<any, any, never, never>;

export interface CommandOperation<
  Name extends string = string,
  Payload extends AnyPayload = AnyPayload,
  Result = any,
> {
  readonly kind: "command";
  readonly name: Name;
  readonly payload: Payload;
  readonly result: Wire<Result>;
  /**
   * Only the user may send it, so the daemon takes it only from a `cli` connection: an agent's adapter
   * or hook can never answer an approval (#1, story 90) or change a permission mode. The CLI
   * refuses these in an agent's shell too (`cli/shellIdentity.ts`). Not authentication: the
   * harness's permission mode contains an agent that tries (ADR-0018).
   */
  readonly humanOnly: boolean;
  /**
   * A hook may not send it (ADR-0015): it would answer for the user or lift a guardrail on agents.
   * Every `humanOnly` command is also hook-forbidden.
   */
  readonly hookForbidden: boolean;
}

export interface QueryOperation<
  Name extends string = string,
  Input extends AnyPayload = AnyPayload,
  Result = any,
> {
  readonly kind: "query";
  readonly name: Name;
  readonly input: Input;
  readonly result: Wire<Result>;
}

export interface StreamOperation<
  Name extends string = string,
  Input extends AnyPayload = AnyPayload,
  Event = any,
> {
  readonly kind: "stream";
  readonly name: Name;
  readonly input: Input;
  readonly event: Wire<Event>;
}

/** What a client sends: the payload's encoded form, which the daemon decodes and checks. */
export type PayloadOf<Op extends CommandOperation> = Op["payload"]["Encoded"];
export type InputOf<Op extends QueryOperation | StreamOperation> = Op["input"]["Encoded"];
export type ResultOf<Op extends CommandOperation | QueryOperation> = Op["result"]["Type"];
export type EventOf<Op extends StreamOperation> = Op["event"]["Type"];

export const commandOperation = <const Name extends string, Payload extends AnyPayload, Result>(
  name: Name,
  spec: {
    readonly payload: Payload;
    readonly result: Wire<Result>;
    readonly humanOnly?: boolean;
    readonly hookForbidden?: boolean;
  },
): CommandOperation<Name, Payload, Result> => ({
  kind: "command",
  name,
  payload: spec.payload,
  result: spec.result,
  humanOnly: spec.humanOnly ?? false,
  hookForbidden: (spec.humanOnly ?? false) || (spec.hookForbidden ?? false),
});

export const queryOperation = <const Name extends string, Input extends AnyPayload, Result>(
  name: Name,
  spec: { readonly input: Input; readonly result: Wire<Result> },
): QueryOperation<Name, Input, Result> => ({
  kind: "query",
  name,
  input: spec.input,
  result: spec.result,
});

export const streamOperation = <const Name extends string, Input extends AnyPayload, Event>(
  name: Name,
  spec: { readonly input: Input; readonly event: Wire<Event> },
): StreamOperation<Name, Input, Event> => ({
  kind: "stream",
  name,
  input: spec.input,
  event: spec.event,
});

/** The result of a command that answers nothing: the engine stores and sends `null`. */
export const NoResult: Wire<null> = Schema.Null;
