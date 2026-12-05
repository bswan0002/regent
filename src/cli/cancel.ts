/**
 * `regent cancel <wait-id>` (#716): the human cancels any Thread's wait. Regent kills the wait's
 * process group by the pid its start captured, and its end wakes the Thread, saying it was
 * cancelled. An agent cancels its own waits with `regent_cancel`, so its shell is refused here.
 */
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { WaitCancel } from "../waits/operations.ts";
import { requireHuman } from "./CliHost.ts";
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
    "Cancel a Thread's wait: its command stops, and the Thread gets a Message saying the wait was cancelled. Only you can run it, not an agent.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      requireHuman("cancel a wait"),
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
