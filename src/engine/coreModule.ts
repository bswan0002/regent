/** Commands the engine itself needs, whatever domain modules run. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ATTENTION_NOTIFY_EFFECT, combine, openAttention } from "../attention/attention.ts";
import { command, type ModuleFactory } from "./Module.ts";
import { commandOperation, NoResult } from "./Operation.ts";
import { EFFECT_FAILED_COMMAND } from "./Worker.ts";

const EffectFailedPayload = Schema.Struct({
  effectId: Schema.String,
  effectType: Schema.String,
  error: Schema.String,
  attempts: Schema.Number,
});

const EffectFailed = commandOperation(EFFECT_FAILED_COMMAND, {
  payload: EffectFailedPayload,
  result: NoResult,
});

export const coreModule: ModuleFactory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    name: "core",
    commands: {
      // An effect that failed for good raises an Attention item, except a failed notify, which
      // would only notify again.
      [EFFECT_FAILED_COMMAND]: command(EffectFailed, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const recorded = { events: [{ type: EFFECT_FAILED_COMMAND, payload }] };
          if (payload.effectType === ATTENTION_NOTIFY_EFFECT) {
            yield* Effect.logWarning("The notify command failed", { error: payload.error });
            return recorded;
          }
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "effect-failed",
            threadId: threadId ?? null,
            causeKey: `effect-failed:${threadId ?? "daemon"}:${payload.effectType}`,
            summary: `regent could not run a ${payload.effectType} effect after ${payload.attempts} attempts: ${payload.error}`,
            hint:
              threadId === undefined
                ? "Check the Daemon log, then retry what you asked for. This clears when the Daemon restarts."
                : "Check `regent show` for the Thread and the Daemon log. This clears when the Thread's next Headless process starts, or when it is archived.",
          });
          return combine(recorded, raised);
        }),
      ),
    },
  };
});
