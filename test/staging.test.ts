/**
 * Staging (#283, #285): a decider stages its events as it decides, and the engine writes and
 * projects each at once, inside the command's transaction. Probe modules only, as in
 * `events.test.ts`: what a caller sees is the result, the refusal, and the stored events.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition, newEvent } from "../src/engine/Event.ts";
import {
  command,
  CommandRejected,
  type ModuleFactory,
  planners,
  projector,
  query,
  stage,
} from "../src/engine/Module.ts";
import { bootDaemon, connect, refusal, tempStateDir } from "./harness.ts";
import { ProbeHistory } from "./probe.ts";

const Noted = eventDefinition("probe.noted", { payload: Schema.Struct({ key: Schema.String }) });
const Returned = eventDefinition("probe.returned", {
  payload: Schema.Struct({ key: Schema.String }),
});

const stagingHelper = () =>
  Effect.gen(function* () {
    yield* stage([newEvent(Noted, { key: "a" })]);
    return [];
  });

/** Compiles only while a helper cannot stage: only a decider has `Staging`. */
// @effect-diagnostics missingEffectContext:off -- TypeScript's own error below is the test.
export const helperThatStages = () =>
  // @ts-expect-error -- the type test: a helper returns what it plans and never stages.
  planners({ deliver: stagingHelper });
// @effect-diagnostics missingEffectContext:error

/** Compiles only while a helper that plans without staging is a planner. */
export const helperThatPlans = () =>
  planners({ deliver: () => Effect.succeed([newEvent(Noted, { key: "a" })]) });

const NotePayload = Schema.Struct({
  key: Schema.String,
  reject: Schema.optionalKey(Schema.Boolean),
});

const stagingModule = () => {
  /**
   * Once armed, the next `probe.note` to decode has read its receipt and waits for `resume`
   * before its transaction.
   */
  const gate = {
    decoding: Deferred.makeUnsafe<void>(),
    resume: Deferred.makeUnsafe<void>(),
    armed: false,
  };
  let decided = 0;
  const gated = NotePayload.pipe(
    Schema.decodeTo(NotePayload, {
      decode: SchemaGetter.transformEffect((note) =>
        gate.armed
          ? Effect.gen(function* () {
              gate.armed = false;
              yield* Deferred.succeed(gate.decoding, undefined);
              yield* Deferred.await(gate.resume);
              return note;
            })
          : Effect.succeed(note),
      ),
      encode: SchemaGetter.passthrough(),
    }),
  );

  const module: ModuleFactory = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE probe_notes (key TEXT NOT NULL)`.pipe(Effect.orDie);
    const countNotes = (key: string) =>
      sql<{
        readonly n: number;
      }>`SELECT COUNT(*) AS n FROM probe_notes WHERE key = ${key}`.pipe(
        Effect.map((rows) => rows[0]!.n),
      );
    return {
      name: "probe-staging",
      commands: {
        "probe.note": command(gated, ({ payload }) =>
          Effect.gen(function* () {
            decided += 1;
            const before = yield* countNotes(payload.key);
            yield* stage([newEvent(Noted, { key: payload.key })]);
            const after = yield* countNotes(payload.key);
            if (payload.reject === true) {
              return yield* new CommandRejected({ reason: "Refused after staging." });
            }
            return {
              events: [newEvent(Returned, { key: payload.key })],
              result: { before, after },
            };
          }),
        ),
      },
      projectors: [
        projector(Noted, (event) =>
          sql`INSERT INTO probe_notes (key) VALUES (${event.payload.key})`.pipe(Effect.asVoid),
        ),
      ],
      queries: {
        [ProbeHistory.name]: query(ProbeHistory, ({ threadId }) =>
          sql<{ readonly event_type: string; readonly payload_json: string }>`
            SELECT event_type, payload_json FROM events WHERE thread_id = ${threadId} ORDER BY sequence
          `.pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ type: row.event_type, payload: JSON.parse(row.payload_json) })),
            ),
          ),
        ),
      },
    };
  });
  return { module, gate, decided: () => decided };
};

const boot = Effect.gen(function* () {
  const probe = stagingModule();
  const daemon = yield* bootDaemon({ stateDir: yield* tempStateDir, modules: [probe.module] });
  const client = yield* connect(daemon.socketPath);
  const history = (threadId: string) => client.query(ProbeHistory, { threadId });
  return { probe, client, history };
});

describe("staging", () => {
  it.effect("shows a staged event to a later read in the same decision", () =>
    Effect.gen(function* () {
      const { client, history } = yield* boot;

      const sent = yield* client.send({
        commandId: "c-1",
        type: "probe.note",
        threadId: "t-1",
        payload: { key: "a" },
      });

      expect(sent).toEqual({ result: { before: 0, after: 1 }, replayed: false });
      // Returned events, from deciders not yet converted, follow the staged ones.
      expect(yield* history("t-1")).toEqual([
        { type: "probe.noted", payload: { key: "a" } },
        { type: "probe.returned", payload: { key: "a" } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("rolls back what a rejected command staged", () =>
    Effect.gen(function* () {
      const { client, history } = yield* boot;
      const rejected = {
        commandId: "c-1",
        type: "probe.note",
        threadId: "t-1",
        payload: { key: "a", reject: true },
      };

      const refused = refusal(yield* client.send(rejected));
      const replayed = refusal(yield* client.send(rejected));
      const next = yield* client.send({
        commandId: "c-2",
        type: "probe.note",
        threadId: "t-1",
        payload: { key: "a" },
      });

      expect(refused.error.message).toBe("Refused after staging.");
      expect(replayed.error.message).toBe("Refused after staging.");
      expect(next).toEqual({ result: { before: 0, after: 1 }, replayed: false });
      expect((yield* history("t-1")).map((event) => event.type)).toEqual([
        "probe.noted",
        "probe.returned",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "stages nothing for a command id another dispatch committed after its receipt read",
    () =>
      Effect.gen(function* () {
        const { probe, client, history } = yield* boot;
        probe.gate.armed = true;
        // On another Thread's lock, so only the receipt orders the two dispatches.
        const late = yield* Effect.forkChild(
          client.send({
            commandId: "c-1",
            type: "probe.note",
            threadId: "t-2",
            payload: { key: "a" },
          }),
        );
        yield* Deferred.await(probe.gate.decoding);

        const first = yield* client.send({
          commandId: "c-1",
          type: "probe.note",
          threadId: "t-1",
          payload: { key: "a" },
        });
        yield* Deferred.succeed(probe.gate.resume, undefined);
        const conflict = refusal(yield* Fiber.join(late));

        expect(first).toEqual({ result: { before: 0, after: 1 }, replayed: false });
        expect(conflict.error.code).toBe("command_id_conflict");
        expect(probe.decided()).toBe(1);
        expect(yield* history("t-2")).toEqual([]);
      }).pipe(Effect.scoped),
  );
});
