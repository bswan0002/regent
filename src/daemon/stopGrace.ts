import * as Duration from "effect/Duration";

/*
 * The Daemon's stop budget (#405). Each timeout nests inside the one before it, so an outer one
 * never cuts an inner one short. A stop request first lets sent deliveries settle (#384), within
 * the CLI's wait for the answer. Then come the CLI's SIGKILL wait, the Daemon's grace exit, the
 * Supervisor's shutdown, and its parts: the interrupt of a running turn and stopping the
 * processes.
 */

/** How long a stop request waits for sent deliveries to be read or put back before it answers. */
export const SETTLE_LIMIT = Duration.seconds(3);

/** How long `regent daemon stop` waits for the Daemon to answer its stop request. */
export const STOP_ANSWER_TIMEOUT = Duration.sum(SETTLE_LIMIT, Duration.seconds(2));

/** After a stop request or signal, how long shutdown may take before the Daemon exits anyway. */
export const STOP_GRACE = Duration.seconds(8);

/** How long `regent daemon stop` waits for a stopping Daemon to exit before it sends SIGKILL. */
export const KILL_AFTER = Duration.sum(STOP_GRACE, Duration.seconds(2));

/**
 * How long the Supervisor may take to stop its processes when the Daemon stops. The rest of the
 * grace is for the Daemon's other finalizers and closing the database.
 */
export const SHUTDOWN_TIMEOUT = Duration.subtract(STOP_GRACE, Duration.seconds(1));

/** Within the shutdown, how long a running turn's interrupt may take before its process is stopped. */
export const SHUTDOWN_INTERRUPT_GRACE = Duration.seconds(2);
