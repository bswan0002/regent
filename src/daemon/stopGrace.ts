import * as Duration from "effect/Duration";

/** After a stop request or signal, how long shutdown may take before the Daemon exits anyway. */
export const STOP_GRACE = Duration.seconds(5);
