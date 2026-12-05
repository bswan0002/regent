/**
 * The daemon composition (#94): the test world runs the modules production runs, in the same
 * order, so tests exercise the daemon shape that ships.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- The test joins real database and socket paths, and reads the source tree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { composeDaemon, moduleList, productionPorts } from "../src/daemon/composition.ts";
import * as Database from "../src/daemon/Database.ts";
import { outlivingTypes } from "../src/engine/Engine.ts";
import {
  DaemonEngine,
  DaemonRoot,
  DaemonSocketPath,
  type ModuleFactory,
} from "../src/engine/Module.ts";
import { HookRuns, makeHookRuns } from "../src/hooks/HookRuns.ts";
import { catalogue } from "./catalogue.ts";
import { tempStateDir } from "./harness.ts";
import { makeWorld } from "./world.ts";

/** Builds each module on a fresh database, with an engine it never reaches. */
const build = (factories: ReadonlyArray<ModuleFactory>) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const sql = yield* Database.open(NodePath.join(dir, "regent.db"), () => {});
    const engine = DaemonEngine.of({
      dispatch: () => Effect.never,
      query: () => Effect.never,
      subscribe: Effect.never,
    });
    const modules = yield* Effect.forEach(factories, (factory) =>
      factory.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(DaemonEngine, engine),
        Effect.provideService(DaemonSocketPath, NodePath.join(dir, "daemon.sock")),
        Effect.provideService(DaemonRoot, dir),
        Effect.provideService(HookRuns, makeHookRuns()),
      ),
    );
    return modules;
  });

const root = NodePath.join(import.meta.dirname, "..");

/** Read from the tree, so a new `operations.ts` counts before the catalogue imports it. */
const declaredOperations = Effect.promise(async () => {
  const files = [
    ...NodeFS.globSync("src/**/operations.ts", { cwd: root }),
    "src/adapters/adapterEvent.ts",
  ];
  const declared = await Promise.all(
    files.map(async (file) => {
      const exports: Record<string, unknown> = await import(
        NodeURL.pathToFileURL(NodePath.join(root, file)).href
      );
      return Object.values(exports).filter(isOperation);
    }),
  );
  return declared.flat();
});

const isOperation = (value: unknown): value is { readonly kind: string; readonly name: string } =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  (value.kind === "command" || value.kind === "query" || value.kind === "stream") &&
  "name" in value &&
  typeof value.name === "string";

/** The modules production builds, from its own ports. */
const productionModules = Effect.gen(function* () {
  const world = yield* makeWorld();
  const ports = yield* Effect.promise(() => productionPorts(world.configDir));
  return yield* build(moduleList(composeDaemon(ports)));
});

const namesOf = (factories: ReadonlyArray<ModuleFactory>) =>
  build(factories).pipe(Effect.map((modules) => modules.map((module) => module.name)));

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
        "hooks",
        "waits",
        "projects",
      ]);
      expect(yield* namesOf(world.modules)).toEqual(production);
    }).pipe(Effect.scoped),
  );
});

describe("the command catalogue", () => {
  it.effect("lists every operation a module declares, and only those", () =>
    Effect.gen(function* () {
      const declared = yield* declaredOperations;
      const listed: ReadonlyArray<unknown> = catalogue.operations;
      const names = (operations: ReadonlyArray<{ readonly name: string }>) =>
        operations.map((operation) => operation.name).toSorted();

      expect(names(declared.filter((operation) => !listed.includes(operation)))).toEqual([]);
      expect(
        names(catalogue.operations.filter((operation) => !declared.includes(operation))),
      ).toEqual([]);
      expect(new Set(names(catalogue.operations)).size).toBe(catalogue.operations.length);
    }),
  );

  it.effect("declares an operation for every command, query, and stream production serves", () =>
    Effect.gen(function* () {
      const modules = yield* productionModules;
      const handlers = modules.flatMap((module) => [
        ...Object.entries(module.commands ?? {}),
        ...Object.entries(module.queries ?? {}),
        ...Object.entries(module.streams ?? {}),
      ]);

      expect(handlers.filter(([, handler]) => handler.operation === undefined)).toEqual([]);
      const served = new Map(handlers.map(([name, handler]) => [name, handler.operation]));
      for (const operation of catalogue.operations) {
        expect(served.get(operation.name)).toBe(operation);
      }
      // Which commands are user-only is read from the operations the daemon registers.
      const humanOnly = modules.flatMap((module) =>
        Object.entries(module.commands ?? {}).filter(([, handler]) => handler.operation?.humanOnly),
      );
      expect(humanOnly.map(([name]) => name).toSorted()).toEqual([
        "approval.answer",
        "project.remove",
        "project.rename",
        "thread.set",
        "wake.budget.reset",
        "workspace.remove",
      ]);
      // A hook may send none of those, nor answer a question or mark the user's inbox read (ADR-0015).
      const hookForbidden = modules.flatMap((module) =>
        Object.entries(module.commands ?? {}).filter(
          ([, handler]) => handler.operation?.hookForbidden,
        ),
      );
      expect(hookForbidden.map(([name]) => name).toSorted()).toEqual([
        "approval.answer",
        "ben.inbox.read",
        "human.inbox.read",
        "project.remove",
        "project.rename",
        "question.answer",
        "thread.set",
        "wait.cancel",
        "wake.budget.reset",
        "workspace.remove",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("the effect types an attach or an archive spares", () => {
  it.effect("are those whose module declares they outlive it", () =>
    Effect.gen(function* () {
      const modules = yield* productionModules;
      const effects = new Map(modules.flatMap((module) => Object.entries(module.effects ?? {})));
      const outliving = outlivingTypes(effects);

      expect(outliving.attach.toSorted()).toEqual([
        "attach.after-start",
        "headless.release",
        "hook.run",
        "request.stall-watch",
        "workspace.create",
        "workspace.restore",
      ]);
      expect(outliving.archive.toSorted()).toEqual([
        "attach.after-start",
        "attach.open",
        "attach.open-timeout",
        "attach.watch",
        "headless.yield",
        "hook.run",
        "request.send",
        "workspace.create",
        "workspace.restore",
        "workspace.start",
      ]);
      for (const [type, handler] of effects) {
        for (const reason of Object.values(handler.outlives ?? {})) {
          expect(reason, type).not.toBe("");
        }
      }
    }).pipe(Effect.scoped),
  );
});
