/** Commands the engine itself needs, whatever domain modules run. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { command, type ModuleFactory } from "./Module.ts";
import { EFFECT_FAILED_COMMAND } from "./Worker.ts";

export const EffectFailedPayload = Schema.Struct({
  effectId: Schema.String,
  effectType: Schema.String,
  error: Schema.String,
  attempts: Schema.Number,
});

export const coreModule: ModuleFactory = Effect.succeed({
  name: "core",
  commands: {
    // Ticket #6 makes this raise an Attention item. Until then it is recorded in the event log.
    [EFFECT_FAILED_COMMAND]: command(EffectFailedPayload, ({ payload }) =>
      Effect.succeed({ events: [{ type: EFFECT_FAILED_COMMAND, payload }] }),
    ),
  },
});
