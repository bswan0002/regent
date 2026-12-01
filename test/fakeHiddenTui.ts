/**
 * A fake hidden-TUI port for socket-seam tests. It records every launch, and the test plays the
 * TUI: it fires hooks with the launch's env, sets what the screen shows, and exits. Closing a
 * launch's scope kills it, as killing its Rex session does.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { type HiddenTui, HiddenTuiError, type HiddenTuiSpec } from "../src/birth/HiddenTui.ts";

export interface FakeTui {
  readonly pid: number;
  readonly spec: HiddenTuiSpec;
  /** Whether regent opened the gate. */
  begun: boolean;
  /** What a screen read returns. */
  screen: string;
  /** How many times regent read the screen. */
  screenReads: number;
  /** Text regent typed, in order. */
  readonly submitted: Array<string>;
  /** Whether regent killed it (closed its Rex session). */
  killed: boolean;
  exited: boolean;
  /** The TUI exits by itself, as on a crash or after `/exit`. */
  readonly exit: Effect.Effect<void>;
  /** Lets `turnSettled` resolve, under `holdTurnSettled`. */
  readonly settleTurn: Effect.Effect<void>;
}

export interface FakeHiddenTuiOptions {
  /** When set, `/exit` does nothing, as a TUI that hangs. */
  readonly ignoreExit?: boolean;
  /** When set, `turnSettled` waits for `settleTurn`, as a transcript slow to get its row. */
  readonly holdTurnSettled?: boolean;
  /** When set, no launch can open a terminal, as with Rex missing or its server down. */
  readonly noRex?: boolean;
  /** When set, killing a TUI leaves its process running, as one stuck in the kernel. */
  readonly survivesKill?: boolean;
}

export const makeFakeHiddenTui = (options: FakeHiddenTuiOptions = {}) => {
  const launches: Array<FakeTui> = [];
  let nextPid = 800_001;

  const hiddenTui: HiddenTui = {
    launch: (spec) =>
      Effect.gen(function* () {
        if (options.noRex === true) {
          return yield* new HiddenTuiError({
            operation: "open a Rex session",
            detail: "rex new failed: the Rex server is not running",
            unavailable: true,
          });
        }
        const exitDeferred = yield* Deferred.make<void>();
        const settled = yield* Deferred.make<void>();
        if (options.holdTurnSettled !== true) yield* Deferred.succeed(settled, undefined);
        const tui: FakeTui = {
          pid: nextPid++,
          spec,
          begun: false,
          screen: "",
          screenReads: 0,
          submitted: [],
          killed: false,
          exited: false,
          exit: Effect.suspend(() => {
            tui.exited = true;
            return Deferred.succeed(exitDeferred, undefined);
          }),
          settleTurn: Deferred.succeed(settled, undefined).pipe(Effect.asVoid),
        };
        launches.push(tui);
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            if (!tui.exited) tui.killed = true;
            return options.survivesKill === true ? Effect.void : tui.exit;
          }),
        );
        return {
          pid: tui.pid,
          processStart: `fake-tui-start-${tui.pid}`,
          begin: Effect.sync(() => {
            tui.begun = true;
          }),
          screen: Effect.sync(() => {
            tui.screenReads++;
            return tui.screen;
          }),
          submit: (text) =>
            Effect.suspend(() => {
              tui.submitted.push(text);
              return text === "/exit" && options.ignoreExit !== true ? tui.exit : Effect.void;
            }),
          turnSettled: Deferred.await(settled),
          exited: Deferred.await(exitDeferred),
          running: Effect.sync(() => !tui.exited),
        };
      }),
  };

  return {
    hiddenTui,
    launches,
    /** The newest launch. */
    get latest(): FakeTui {
      const last = launches.at(-1);
      if (last === undefined) throw new Error("No hidden TUI has launched");
      return last;
    },
  };
};

/** For Daemons whose tests never birth a Thread. */
export const unusedHiddenTui: HiddenTui = makeFakeHiddenTui().hiddenTui;
