/**
 * The Daemon composition (#94): the test world runs the modules production runs, in the same
 * order, so tests exercise the Daemon shape that ships.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- The test joins real database and socket paths.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { composeDaemon, moduleList, productionPorts } from "../src/daemon/composition.ts";
import * as Database from "../src/daemon/Database.ts";
import { DaemonEngine, DaemonSocketPath, type ModuleFactory } from "../src/engine/Module.ts";
import { tempStateDir } from "./harness.ts";
import { makeWorld } from "./world.ts";

/** Builds each module on a fresh database, with an engine it never reaches, and names it. */
const namesOf = (factories: ReadonlyArray<ModuleFactory>) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const sql = yield* Database.open(NodePath.join(dir, "regent.db"), () => {});
    const engine = DaemonEngine.of({ dispatch: () => Effect.never, subscribe: Effect.never });
    const modules = yield* Effect.forEach(factories, (factory) =>
      factory.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(DaemonEngine, engine),
        Effect.provideService(DaemonSocketPath, NodePath.join(dir, "daemon.sock")),
      ),
    );
    return modules.map((module) => module.name);
  });

describe("the test world", () => {
  it.effect("runs the modules production runs, in the same order", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const ports = yield* Effect.promise(() => productionPorts(world.configDir));
      const production = yield* namesOf(moduleList(composeDaemon(ports)));

      expect(production).toEqual([
        "threads",
        "attention",
        "adapter",
        "headless",
        "attach",
        "requests",
        "workspaces",
      ]);
      expect(yield* namesOf(world.modules)).toEqual(production);
    }).pipe(Effect.scoped),
  );
});
