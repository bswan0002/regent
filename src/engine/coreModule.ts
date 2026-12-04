/** Commands the engine itself needs, whatever domain modules run. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { openAttention } from "../attention/attention.ts";
import { eventDefinition, newEvent } from "./Event.ts";
import { command, type ModuleFactory, stage } from "./Module.ts";
import { commandOperation, NoResult } from "./Operation.ts";
import { EFFECT_FAILED_COMMAND } from "./Worker.ts";

/** The record of a failed effect's report, under the command's name. No module projects it. */
const EffectFailed = eventDefinition(EFFECT_FAILED_COMMAND, {
  payload: Schema.Struct({
    effectId: Schema.String,
    effectType: Schema.String,
    error: Schema.String,
    attempts: Schema.Number,
  }),
});

const EffectFailedCommand = commandOperation(EffectFailed.name, {
  payload: EffectFailed.payload,
  result: NoResult,
});

export const coreModule: ModuleFactory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    name: "core",
    commands: {
      // An effect that failed for good raises an attention item.
      [EFFECT_FAILED_COMMAND]: command(
        EffectFailedCommand,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            const raised = yield* openAttention(sql, commandId, now, {
              kind: "effect-failed",
              threadId: threadId ?? null,
              causeKey: `effect-failed:${threadId ?? "daemon"}:${payload.effectType}`,
              summary: `Regent could not run a ${payload.effectType} effect after ${payload.attempts} attempts: ${payload.error}`,
              hint:
                threadId === undefined
                  ? "Check the daemon log, then retry what you asked for. This clears when the daemon restarts."
                  : "Check `regent show` for the Thread and the daemon log. This clears when the Thread's next headless process starts, or when it is archived.",
            });
            yield* stage([newEvent(EffectFailed, payload), ...raised.events]);
            return {};
          }),
      ),
    },
  };
});
