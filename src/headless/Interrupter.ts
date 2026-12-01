/**
 * Interrupting one Headless process's running turn: at once, or at the next tool boundary, with
 * an acknowledgement timeout after which the process is killed.
 *
 * Prior art, t3code at commit 73c1866: Claude's `interruptTurn` (`ClaudeAdapterV2.ts:15161-15247`)
 * waits 10 s for `interrupt()`, and the stop tests (`O2/ThreadStop.test.ts:1770+,2340-2365`)
 * cover an interrupt that is never acknowledged. Deviations:
 * - On a missed acknowledgement t3code leaves the turn open for the user to Force stop. regent
 *   has no one to ask Headless, so it kills the process (amendment 14 of #1); the exit then
 *   cuts the turn and puts unread prompts back in the Inbox.
 * - Interrupt at the next tool boundary is regent's own (#1, "Driver interface"), used by
 *   Attach. A boundary is the end of a tool call, which both Drivers report as `tool-ended`
 *   activity. Once an interrupt is under way, boundaries are ignored: pi's abort ends the tool
 *   it cuts with its own `tool_execution_end` (amendment 6), which must not fire a second one.
 */
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { DriverError } from "./Driver.ts";

/** How long a Harness may take to acknowledge an interrupt before regent kills it. */
const INTERRUPT_ACK_TIMEOUT = Duration.seconds(15);
/** How long an interrupt waits for a tool boundary before it interrupts at once. */
const TOOL_BOUNDARY_TIMEOUT = Duration.seconds(30);

/** `interrupted`: the Harness acknowledged. `killed`: it did not, so the process was stopped. */
export type InterruptResult = "interrupted" | "killed";

export interface InterrupterOptions {
  /** The Driver's interrupt: resolves when the Harness acknowledges. */
  readonly interrupt: Effect.Effect<void, DriverError>;
  /** Stops the process for good and resolves once it has exited. */
  readonly kill: Effect.Effect<void>;
  readonly ackTimeout?: Duration.Input;
  readonly boundaryTimeout?: Duration.Input;
}

export interface Interrupter {
  readonly interrupt: (options?: {
    readonly atToolBoundary?: boolean;
  }) => Effect.Effect<InterruptResult>;
  /** Call on every tool boundary the process reports. */
  readonly toolBoundary: Effect.Effect<void>;
}

export const makeInterrupter = (options: InterrupterOptions): Interrupter => {
  let inFlight: Deferred.Deferred<InterruptResult> | undefined;
  let armed: Deferred.Deferred<void> | undefined;

  const fire: Effect.Effect<InterruptResult> = Effect.suspend(() => {
    if (inFlight !== undefined) return Deferred.await(inFlight);
    const done = Deferred.makeUnsafe<InterruptResult>();
    inFlight = done;
    armed = undefined;
    return options.interrupt.pipe(
      Effect.timeoutOption(options.ackTimeout ?? INTERRUPT_ACK_TIMEOUT),
      Effect.flatMap((acked) =>
        acked._tag === "Some"
          ? Effect.succeed("interrupted" as const)
          : Effect.logWarning("The Harness never acknowledged an interrupt; killing it").pipe(
              Effect.andThen(options.kill),
              Effect.as("killed" as const),
            ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("An interrupt failed; killing the process", {
          error: error.message,
        }).pipe(Effect.andThen(options.kill), Effect.as("killed" as const)),
      ),
      Effect.tap((result) => Deferred.succeed(done, result)),
      Effect.ensuring(
        Effect.sync(() => {
          if (inFlight === done) inFlight = undefined;
        }),
      ),
      Effect.uninterruptible,
    );
  });

  const atBoundary = Effect.suspend(() => {
    if (inFlight !== undefined) return Deferred.await(inFlight);
    const boundary = armed ?? Deferred.makeUnsafe<void>();
    armed = boundary;
    return Deferred.await(boundary).pipe(
      Effect.timeoutOption(options.boundaryTimeout ?? TOOL_BOUNDARY_TIMEOUT),
      Effect.andThen(fire),
    );
  });

  return {
    interrupt: (interruptOptions = {}) =>
      interruptOptions.atToolBoundary === true ? atBoundary : fire,
    toolBoundary: Effect.suspend(() => {
      if (inFlight !== undefined || armed === undefined) return Effect.void;
      const boundary = armed;
      armed = undefined;
      return Deferred.succeed(boundary, undefined).pipe(Effect.asVoid);
    }),
  };
};
