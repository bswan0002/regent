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
  let armed = false;
  const failAfterSend = (engine: EngineHandle): EngineHandle => ({
    ...engine,
    dispatch: (command, options) =>
      engine.dispatch(command, options).pipe(
        Effect.flatMap((result) => {
          if (command.type !== DELIVERY_SEND || !armed) return Effect.succeed(result);
          armed = false;
          return Effect.fail(new CommandRejected({ reason: "the daemon died after the send" }));
        }),
      ),
  });
  return {
    /** The `instrument` option that wraps the headless module's engine. */
    instrument: (modules: DaemonModuleSet): DaemonModuleSet => ({
      ...modules,
      headless: modules.headless.pipe(Effect.updateService(DaemonEngine, failAfterSend)),
    }),
    failNext: () => {
      armed = true;
    },
  };
};
