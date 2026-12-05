/** The waits module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { commandOperation } from "../engine/Operation.ts";

/** A pending wait as `regent show`, its `--json` output, and the TUI show it (#718). */
export const PendingWait = Schema.Struct({
  id: Schema.String,
  /** The command as an argv array. */
  command: Schema.Array(Schema.String),
  /** When it started, as ISO 8601: how long it has run is the time since. */
  startedAt: Schema.String,
  /** How long it may run before Regent stops it; null for a wait started before #718. */
  timeoutMs: Schema.NullOr(Schema.Number),
  /** Where its output goes. */
  logPath: Schema.String,
});
export type PendingWait = typeof PendingWait.Type;

/** `regent_wait` (#710): a Thread starts a wait on a command, which returns at once. */
export const WAIT_START = "wait.start";

/** A wait's timeout when the agent sets none (#715): 2 hours. */
export const DEFAULT_WAIT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export const WaitStart = commandOperation(WAIT_START, {
  payload: Schema.Struct({
    /** The command as an argv array, not a shell string. */
    command: Schema.Array(Schema.String),
    /** How long it may run before Regent stops it (#715). Absent: `DEFAULT_WAIT_TIMEOUT_MS`. */
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    from: AgentCredentials,
  }),
  result: Schema.Struct({
    waitId: Schema.String,
    /** Where its output goes, for the agent to read in full. */
    logPath: Schema.String,
    next: Schema.String,
  }),
});

/**
 * Cancels a wait (#716): `regent_cancel` with a wait id, for the calling Thread's own waits, or
 * `regent cancel <wait-id>`, the human's, for any. Without `from`, the human asks.
 */
export const WAIT_CANCEL = "wait.cancel";

export const WaitCancel = commandOperation(WAIT_CANCEL, {
  payload: Schema.Struct({
    waitId: Schema.String,
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: Schema.Struct({
    waitId: Schema.String,
    /** `cancelling`: Regent kills its process group, and its end wakes its Thread. */
    status: Schema.Literals(["cancelling", "already ended"]),
  }),
  // Not a hook's (ADR-0015): without credentials it acts as the human, on any Thread's wait.
  hookForbidden: true,
});
