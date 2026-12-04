/**
 * Fails the next send the headless module records, after it commits (#560): the delivery is
 * sent, and nothing reaches the harness, as when the daemon dies between recording the send and
 * pushing it.
 */
import * as Effect from "effect/Effect";
import type { DaemonModuleSet } from "../src/daemon/composition.ts";
import { CommandRejected, DaemonEngine, type EngineHandle } from "../src/engine/Module.ts";
import { DELIVERY_SEND } from "../src/headless/reports.ts";

export const failingSends = () => {
  let armed: Effect.Effect<void> | undefined;
  const failAfterSend = (engine: EngineHandle): EngineHandle => ({
    ...engine,
    dispatch: (command, options) =>
      engine.dispatch(command, options).pipe(
        Effect.flatMap((result) => {
          const atSend = armed;
          if (command.type !== DELIVERY_SEND || atSend === undefined) {
            return Effect.succeed(result);
          }
          armed = undefined;
          return atSend.pipe(
            Effect.andThen(
              Effect.fail(new CommandRejected({ reason: "the daemon died after the send" })),
            ),
          );
        }),
      ),
  });
  return {
    /** The `instrument` option that wraps the headless module's engine. */
    instrument: (modules: DaemonModuleSet): DaemonModuleSet => ({
      ...modules,
      headless: modules.headless.pipe(Effect.updateService(DaemonEngine, failAfterSend)),
    }),
    /** Fails the next send once it commits, after running `atSend`, such as a crash image. */
    failNext: (atSend: Effect.Effect<void> = Effect.void) => {
      armed = atSend;
    },
  };
};
