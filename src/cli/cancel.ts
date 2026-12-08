/**
 * `regent cancel <wait-id>` (#716): the human, or any agent (ADR-0020), cancels any Thread's wait.
 * Regent kills the wait's process group by the pid its start captured, and its end wakes the
 * Thread, saying it was cancelled and by whom.
 */
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { WaitCancel } from "../waits/operations.ts";
import { refuseInHookShell } from "./CliHost.ts";
import { jsonFlag, printJson } from "./output.ts";
import { shellVerbs } from "./threads.ts";

const cancelCommand = Command.make("cancel", {
  waitId: Argument.String("wait-id").pipe(
    Argument.withDescription(
      "The wait's id, such as wait-1b2c…, as regent_wait gave it to the Thread.",
    ),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Cancel a Thread's wait: its command stops, and the Thread gets a Message saying the wait was cancelled.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      refuseInHookShell("cancel a wait"),
      Effect.scoped(
        Effect.gen(function* () {
          const verbs = yield* shellVerbs;
          const { result } = yield* verbs.command(WaitCancel, { waitId: flags.waitId });
          if (flags.json) return yield* printJson(result);
          yield* Console.log(
            result.status === "cancelling"
              ? `Cancelling ${result.waitId}: Regent kills its command, then wakes its Thread.`
              : `${result.waitId} had already ended.`,
          );
        }),
      ),
    ),
  ),
);

export const cancelCommands = [cancelCommand] as const;
