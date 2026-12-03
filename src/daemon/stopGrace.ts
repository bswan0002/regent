import * as Duration from "effect/Duration";

/*
 * The Daemon's stop budget (#405). Each timeout nests inside the one before it, so an outer one
 * never cuts an inner one short: the CLI's SIGKILL wait, then the Daemon's grace exit, then the
 * Supervisor's shutdown, then its parts: the interrupt of a running turn and stopping the
 * processes. A part added to the shutdown, such as letting deliveries settle (#384), comes out
 * of SHUTDOWN_TIMEOUT, and STOP_GRACE grows if they no longer fit.
 */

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
