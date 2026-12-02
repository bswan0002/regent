/**
 * Event definitions (#247, #254): a projector or reaction registered against a definition gets its
 * payload typed, and the engine still dispatches by name. No event is built, projected, or reacted
 * to without a definition; a probe module declares its own.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { eventDefinition, isEvent, newEvent } from "../src/engine/Event.ts";
import {
  command,
  type Module,
  type ModuleFactory,
  type NewEvent,
  type Projector,
  projector,
  type Reaction,
  reaction,
  type StoredEvent,
} from "../src/engine/Module.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";

const Pinged = eventDefinition("probe.pinged", {
  payload: Schema.Struct({ key: Schema.String, count: Schema.Number }),
});

const Ponged = eventDefinition("probe.ponged", { payload: Schema.Struct({ key: Schema.String }) });

/** Compiles only while `Pinged` has no `missing`: `pnpm typecheck` runs the check. */
export const projectorReadsAFieldTheDefinitionLacks = projector(Pinged, (event) => {
  // @ts-expect-error -- the type test: a projector cannot read a field its definition lacks.
  const missing: unknown = event.payload.missing;
  return Effect.sync(() => [event.payload.key, event.payload.count, missing]);
});

/** Compiles only while `Pinged`'s `count` is a number. */
export const emitterBuildsAWrongPayload = () =>
  // @ts-expect-error -- the type test: an emitter cannot build a payload its definition refuses.
  newEvent(Pinged, { key: "a", count: "one" });

/** Compiles only while a committed event is untyped until it is checked against a definition. */
export const peekReadsThroughTheDefinition = (event: StoredEvent) => {
  // @ts-expect-error -- the type test: an unchecked event's payload is unknown.
  const unchecked: string = event.payload.key;
  return isEvent(Pinged, event) ? [unchecked, event.payload.key] : [unchecked];
};

/** Compiles only while an event can be built from its definition alone. */
export const emitterBuildsAnEventByName = (): NewEvent =>
  // @ts-expect-error -- the type test: no event is built from a bare name and payload.
  ({ type: Pinged.name, payload: { key: "a", count: 1 } });

const bareProjector: Projector = () => Effect.void;
const bareReaction: Reaction = () => Effect.succeed([]);

/** Compiles only while a projector or reaction is registered against a definition. */
export const moduleRegistersByName = (): Module => ({
  name: "probe-bare",
  projectors: {
    // @ts-expect-error -- the type test: no projector is registered by name alone.
    [Ponged.name]: bareProjector,
  },
  reactions: {
    // @ts-expect-error -- the type test: no reaction is registered by name alone.
    [Ponged.name]: bareReaction,
  },
});

const pingModule = (seen: Array<string>, options: { readonly misfiled?: boolean } = {}) => {
  const module: ModuleFactory = Effect.succeed({
    name: "probe-ping",
    commands: {
      "probe.ping": command(Schema.Struct({ key: Schema.String }), ({ payload }) =>
        Effect.succeed({
          events: [
            newEvent(Pinged, { key: payload.key, count: 1 }),
            newEvent(Ponged, { key: payload.key }),
          ],
        }),
      ),
    },
    projectors: {
      [options.misfiled === true ? Ponged.name : Pinged.name]: projector(Pinged, (event) =>
        Effect.sync(() => seen.push(`projected ${event.payload.key} ${event.payload.count}`)),
      ),
      ...(options.misfiled === true
        ? {}
        : {
            [Ponged.name]: projector(Ponged, (event) =>
              Effect.sync(() => seen.push(`projected ponged ${event.payload.key}`)),
            ),
          }),
    },
    reactions: {
      [Pinged.name]: reaction(Pinged, (event, cause) =>
        Effect.sync(() => {
          seen.push(`reacted ${event.payload.key} to ${cause.type}`);
          return [];
        }),
      ),
    },
  });
  return module;
};

describe("event definitions", () => {
  it.effect("project and react to each event through its definition, by name", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const daemon = yield* bootDaemon({
        stateDir: yield* tempStateDir,
        modules: [pingModule(seen)],
      });
      const client = yield* connect(daemon.socketPath);

      const sent = yield* client.send({
        commandId: "c-1",
        type: "probe.ping",
        threadId: "t-1",
        payload: { key: "a" },
      });

      expect(sent).toEqual({ result: null, replayed: false });
      expect(seen).toEqual(["projected a 1", "projected ponged a", "reacted a to probe.ping"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuse a projector registered under another event's name", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        bootDaemon({
          stateDir: yield* tempStateDir,
          modules: [pingModule([], { misfiled: true })],
        }),
      );

      expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "booted").toContain(
        "probe-ping registers a projector for probe.pinged as probe.ponged.",
      );
    }).pipe(Effect.scoped),
  );
});
