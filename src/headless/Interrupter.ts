/**
 * Interrupting one headless process's running turn: at once, or at the next tool boundary, with
 * an acknowledgement timeout after which the process is killed.
 *
 * Prior art, t3code at commit 73c1866: Claude's `interruptTurn` (`ClaudeAdapterV2.ts:15161-15247`)
 * waits 10 s for `interrupt()`, and the stop tests (`O2/ThreadStop.test.ts:1770+,2340-2365`)
 * cover an interrupt that is never acknowledged. Deviations:
 * - On a missed acknowledgement t3code leaves the turn open for the user to Force stop. regent
 *   has no one to ask headless, so it kills the process (amendment 14 of #1); the exit then
 *   cuts the turn and puts unread prompts back in the inbox.
 * - Interrupt at the next tool boundary is regent's own (#1, "driver interface"), used by
 *   attach. A boundary is the end of a tool call, which both drivers report as `tool-ended`
 *   activity. Once an interrupt is under way, boundaries are ignored: pi's abort ends the tool
 *   it cuts with its own `tool_execution_end` (amendment 6), which must not fire a second one.
 */
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DriverError } from "./Driver.ts";

/** How long a harness may take to acknowledge an interrupt before regent kills it. */
const INTERRUPT_ACK_TIMEOUT = Duration.seconds(15);
/** How long an interrupt waits for a tool boundary before it interrupts at once. */
const TOOL_BOUNDARY_TIMEOUT = Duration.seconds(30);

/** `interrupted`: the harness acknowledged. `killed`: it did not, so the process was stopped. */
export type InterruptResult = "interrupted" | "killed";

/**
 * What the user does to an attach's wait for a tool boundary (#501): `now` interrupts at once, and
 * `stand-down` calls the interrupt off, so the turn goes on.
 */
export const AttachSignal = Schema.Literals(["now", "stand-down"]);
export type AttachSignal = typeof AttachSignal.Type;

export interface InterrupterOptions {
  /** The driver's interrupt: resolves when the harness acknowledges. */
  readonly interrupt: Effect.Effect<void, DriverError>;
  /** Stops the process for good and resolves once it has exited. */
  readonly kill: Effect.Effect<void>;
  /** Runs once an interrupt is waiting for a tool boundary, so peek can show it. */
  readonly onArmed?: Effect.Effect<void>;
  readonly ackTimeout?: Duration.Input;
  readonly boundaryTimeout?: Duration.Input;
}

export interface Interrupter {
  /** `idle`: the turn ended by itself while waiting for a tool boundary. */
  readonly interrupt: (options?: {
    readonly atToolBoundary?: boolean;
  }) => Effect.Effect<InterruptResult | "idle">;
  /**
   * An attach's interrupt at the next tool boundary (#501). While it waits, `signal` can make it
   * interrupt at once, or call it off: `stood-down`, and nothing was interrupted. Once the
   * interrupt is under way, the signal changes nothing.
   */
  readonly interruptForAttach: (
    signal: Effect.Effect<AttachSignal>,
  ) => Effect.Effect<InterruptResult | "idle" | "stood-down">;
  /** Call on every tool boundary the process reports. */
  readonly toolBoundary: Effect.Effect<void>;
  /** Call when the running turn ends: an interrupt waiting for a boundary has nothing to stop. */
  readonly turnEnded: Effect.Effect<void>;
}

export const makeInterrupter = (options: InterrupterOptions): Interrupter => {
  let inFlight: Deferred.Deferred<InterruptResult> | undefined;
  /** Resolves true at a tool boundary, false when the turn ended first. */
  let armed: Deferred.Deferred<boolean> | undefined;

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
          : Effect.logWarning("The harness never acknowledged an interrupt; killing it").pipe(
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

  /** Arms for the next tool boundary and waits: `ended` when the turn ended first. */
  const boundaryWait = Effect.suspend(() => {
    const fresh = armed === undefined;
    const boundary = armed ?? Deferred.makeUnsafe<boolean>();
    armed = boundary;
    return (fresh && options.onArmed !== undefined ? options.onArmed : Effect.void).pipe(
      Effect.andThen(Deferred.await(boundary)),
      Effect.timeoutOption(options.boundaryTimeout ?? TOOL_BOUNDARY_TIMEOUT),
      // A boundary, or none in time: either way it interrupts.
      Effect.map((reached) =>
        reached._tag === "Some" && !reached.value ? ("ended" as const) : ("reached" as const),
      ),
    );
  });

  const afterWait = (outcome: "ended" | "reached" | "now") =>
    outcome === "ended" ? Effect.succeed("idle" as const) : fire;

  const atBoundary = Effect.suspend(() =>
    inFlight !== undefined
      ? Deferred.await(inFlight)
      : boundaryWait.pipe(Effect.flatMap(afterWait)),
  );

  // A stand-down leaves the boundary armed, which releases no one when it comes.
  const forAttach = (signal: Effect.Effect<AttachSignal>) =>
    Effect.suspend(() =>
      inFlight !== undefined
        ? Deferred.await(inFlight)
        : Effect.raceFirst(boundaryWait, signal).pipe(
            Effect.flatMap((outcome) =>
              outcome === "stand-down" ? Effect.succeed("stood-down" as const) : afterWait(outcome),
            ),
          ),
    );

  const release = (atBoundary: boolean) =>
    Effect.suspend(() => {
      if (inFlight !== undefined || armed === undefined) return Effect.void;
      const boundary = armed;
      armed = undefined;
      return Deferred.succeed(boundary, atBoundary).pipe(Effect.asVoid);
    });

  return {
    interrupt: (interruptOptions = {}) =>
      interruptOptions.atToolBoundary === true ? atBoundary : fire,
    interruptForAttach: forAttach,
    toolBoundary: release(true),
    turnEnded: release(false),
  };
};
