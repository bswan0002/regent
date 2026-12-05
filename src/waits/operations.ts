/** The waits module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { commandOperation } from "../engine/Operation.ts";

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
