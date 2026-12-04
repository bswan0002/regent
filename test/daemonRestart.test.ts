/**
 * `regent daemon restart` (#210), against in-process daemons. The launcher the CLI uses to stop
 * and start the daemon is swapped for one that closes the first daemon's scope, as a planned
 * stop closes it, and boots the next on the same directories.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a newer schema head into the test's own database, and makes a database file for the preflight.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { DaemonLauncher } from "../src/client/ensureDaemon.ts";
import {
  restartDaemon,
  type RestartPlan,
  STUCK_GRACE,
  stuckDeliveries,
} from "../src/client/restartDaemon.ts";
import * as Database from "../src/daemon/Database.ts";
import { statePaths } from "../src/paths.ts";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import { stoppedInProcess, tempStateDir } from "./harness.ts";
import { readOutsideDaemon } from "./realWait.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;

/**
 * A first daemon, and a launcher whose stop closes it and whose start boots the next one, which
 * `next()` returns once it runs.
 */
const restartable = (
  options: Omit<AttachSetupOptions, "dirs"> = {},
  grace: Duration.Duration = STUCK_GRACE,
) =>
  Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const testScope = yield* Effect.scope;
    const firstScope = yield* Scope.fork(testScope, "sequential");
    const first = yield* setupAttach({ ...options, dirs }).pipe(Scope.provide(firstScope));
    const log: Array<string> = [];
    let next: Running | undefined;
    const launcher: DaemonLauncher = {
      stop: () =>
        Effect.sync(() => log.push("stop")).pipe(
          Effect.andThen(Scope.close(firstScope, Exit.void)),
          Effect.as(stoppedInProcess),
        ),
      spawn: () =>
        Effect.gen(function* () {
          log.push("spawn");
          next = yield* setupAttach({ ...options, dirs }).pipe(Scope.provide(testScope));
          // No pid: it runs in this process, which must never be signalled.
          return { pid: undefined, code: undefined };
        }).pipe(Effect.orDie),
    };
    const plans: Array<RestartPlan> = [];
    const restart = restartDaemon(
      statePaths(dirs.stateDir),
      { client: "cli" },
      (plan) => Effect.sync(() => plans.push(plan)),
      { launcher, grace },
    );
    return { first, dirs, log, plans, restart, next: () => next! };
  });

const label = (thread: { readonly project: string; readonly name: string }) =>
  `${thread.project}/${thread.name}`;

describe("regent daemon restart", () => {
  it.effect(
    "says which headless turn it cuts, restarts, and the new daemon continues the turn for free",
    () =>
      Effect.gen(function* () {
        const { first, log, plans, restart, next } = yield* restartable();
        const thread = (yield* first.verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* first.verbs.human.send({ to: { ref: thread.id }, body: "Long job." });
        yield* first.drain();
        expect(first.fake.prompts).toHaveLength(1);
        yield* first.fake.latest.startTurn;
        yield* first.fake.latest.handled;
        yield* first.drain();
        expect((yield* first.regent.show(thread.id)).turnState).toBe("working");

        const outcome = yield* restart;

        expect(log).toEqual(["stop", "spawn"]);
        expect(plans).toEqual([
          {
            daemon: expect.objectContaining({ pid: process.pid }),
            turns: 1,
            continued: [label(thread)],
            approvals: [],
            attached: [],
            background: 0,
          },
        ]);
        expect(outcome).toMatchObject({ _tag: "Restarted", to: { pid: process.pid } });
        yield* next().drain();
        expect(next().fake.prompts).toHaveLength(1);
        expect(next().fake.prompts[0]).toContain("Regent was restarted");
        expect(next().fake.prompts[0]).toContain("Continue where you left off.");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a pi TUI attached across the restart, and its adapter reconnects", () =>
    Effect.gen(function* () {
      const { first, plans, restart, next } = yield* restartable();
      const { thread } = yield* first.idleThread;
      yield* first.attachRunning(thread.id);

      yield* restart;

      expect(plans[0]?.attached).toEqual([label(thread)]);
      expect((yield* next().regent.show(thread.id)).attach).toMatchObject({ status: "running" });
      yield* readOutsideDaemon(
        "the TUI's pi extension reconnects to the new daemon as the Thread's adapter",
        next().regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );
    }).pipe(Effect.scoped),
  );

  // Live: the grace is real time, in which the TUI's adapter reconnects and is pushed the Message
  // again. This fake pi never reads it and never starts a turn, which a real one would.
  it.live(
    "reports a delivery the reconnected TUI never reads as stuck, though the Thread shows working",
    () =>
      Effect.gen(function* () {
        const { first, restart, next } = yield* restartable({}, Duration.seconds(3));
        const { thread } = yield* first.idleThread;
        const { pi } = yield* first.attachRunning(thread.id);
        yield* first.verbs.human.send({ to: { ref: thread.id }, body: "Read me." });
        yield* first.drain();
        yield* pi.received(1);
        const pushed = (yield* first.regent.show(thread.id)).recentMessages[0]!;
        expect(pushed.status).toBe("delivering");

        const outcome = yield* restart;

        expect(outcome).toMatchObject({
          _tag: "Restarted",
          stuck: [{ thread: label(thread), message: pushed.id, reason: "no-turn" }],
        });
        expect(yield* next().regent.show(thread.id)).toMatchObject({
          turnState: "working",
          attach: { adapter: true },
        });
      }).pipe(Effect.scoped),
  );

  // #586: the check reads every delivering Message, not only the Thread's 10 most recent.
  it.live("reports a stuck delivery older than the Thread's 10 most recent Messages", () =>
    Effect.gen(function* () {
      const { first, restart } = yield* restartable({}, Duration.seconds(3));
      const { thread } = yield* first.idleThread;
      const { pi } = yield* first.attachRunning(thread.id);
      yield* first.verbs.human.send({ to: { ref: thread.id }, body: "Read me." });
      yield* first.drain();
      yield* pi.received(1);
      const pushed = (yield* first.regent.show(thread.id)).recentMessages[0]!;
      for (let index = 0; index < 10; index++) {
        yield* first.verbs.human.send({ to: { ref: thread.id }, body: `Later ${index}.` });
      }
      yield* first.drain();
      const shown = yield* first.regent.show(thread.id);
      expect(shown.recentMessages.map((message) => message.id)).not.toContain(pushed.id);

      const outcome = yield* restart;

      // pi's adapter takes every push, so the later Messages are delivering, and stuck, too.
      expect(outcome._tag === "Restarted" && outcome.stuck).toContainEqual({
        thread: label(thread),
        message: pushed.id,
        reason: "no-turn",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reports no stuck delivery once the TUI reads what it was pushed", () =>
    Effect.gen(function* () {
      const { first, restart } = yield* restartable({}, Duration.zero);
      const { thread } = yield* first.idleThread;
      const { pi } = yield* first.attachRunning(thread.id);
      yield* first.verbs.human.send({ to: { ref: thread.id }, body: "Read me." });
      yield* first.drain();
      yield* pi.received(1);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* pi.settles();
      yield* first.drain();

      expect(yield* restart).toMatchObject({ _tag: "Restarted", stuck: [] });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses while a Codex TUI shares a headless process, and names its Thread", () =>
    Effect.gen(function* () {
      const { first, log, plans, restart } = yield* restartable({ harness: "codex" });
      const { thread } = yield* first.idleThread;
      yield* first.verbs.human.attach({ thread: { ref: thread.id } });
      yield* first.layout.opened(1);
      const wrapper = first.wrapperFor(first.layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* first.drain();
      expect((yield* first.regent.show(thread.id)).attach?.status).toBe("running");

      const refused = yield* Effect.flip(restart);

      expect(refused.message).toBe(
        `Regent did not restart the daemon, which keeps running: it would end the attach of ${label(thread)} (its Codex TUI shares the headless process, which a restart stops). Detach it with \`regent detach\`, then retry.`,
      );
      expect(log).toEqual([]);
      expect(plans).toEqual([]);
      expect((yield* first.regent.show(thread.id)).attach).toMatchObject({ status: "running" });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses before stopping anything when this build cannot run on the database", () =>
    Effect.gen(function* () {
      const { first, dirs, log, restart } = yield* restartable();
      const db = new NodeSqlite.DatabaseSync(statePaths(dirs.stateDir).database);
      db.exec(
        "INSERT INTO regent_migrations (migration_id, name) VALUES (9999, 'from_the_future')",
      );
      db.close();

      const refused = yield* Effect.flip(restart);

      expect(refused.message).toContain(
        "Regent did not restart the daemon, which keeps running: this build cannot run on the state database:",
      );
      expect(refused.message).toContain("has schema version 9999");
      expect(log).toEqual([]);
      expect(
        (yield* first.verbs.human.create({ where: { project: "alpha" } })).thread,
      ).toMatchObject({ project: "alpha" });
    }).pipe(Effect.scoped),
  );
});

describe("Database.preflight", () => {
  it.effect("passes a state directory that has no database yet, and creates none", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      yield* Database.preflight(
        NodePath.join(dir, "regent.sqlite"),
        NodePath.join(dir, "scratch.sqlite"),
      );
      expect(NodeFS.readdirSync(dir)).toEqual([]);
    }),
  );

  it.effect("migrates a copy of an older database and leaves the database as it was", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const databasePath = NodePath.join(dir, "regent.sqlite");
      const old = new NodeSqlite.DatabaseSync(databasePath);
      old.exec("CREATE TABLE kept (id INTEGER)");
      old.close();

      yield* Database.preflight(databasePath, NodePath.join(dir, "scratch.sqlite"));

      const after = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      after.close();
      expect(tables).toEqual([{ name: "kept" }]);
      expect(NodeFS.readdirSync(dir)).toEqual(["regent.sqlite"]);
    }),
  );

  it.effect("refuses a database that ran a later migration but not an earlier one", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const databasePath = NodePath.join(dir, "regent.sqlite");
      yield* Effect.scoped(Database.open(databasePath, () => {}, "crash"));
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("DELETE FROM regent_migrations WHERE migration_id = 2");
      db.close();

      const refused = yield* Effect.flip(
        Database.preflight(databasePath, NodePath.join(dir, "scratch.sqlite")),
      );

      expect(refused._tag).toBe("DatabaseSkipsMigrations");
      expect(refused.message).toContain("but not 2_thread_identity");
    }),
  );

  it.effect("fails when the migrations do not apply", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const databasePath = NodePath.join(dir, "regent.sqlite");
      const old = new NodeSqlite.DatabaseSync(databasePath);
      // The first migration makes `threads`; a table already in its way makes it fail.
      old.exec("CREATE TABLE threads (id INTEGER)");
      old.close();

      const failed = yield* Effect.flip(
        Database.preflight(databasePath, NodePath.join(dir, "scratch.sqlite")),
      );

      expect(failed._tag).toBe("DatabaseOpenError");
      expect(NodeFS.readdirSync(dir)).toEqual(["regent.sqlite"]);
    }),
  );
});

describe("stuckDeliveries", () => {
  type State = Parameters<typeof stuckDeliveries>[0][number];
  const stuck = (overrides: Partial<State>) =>
    stuckDeliveries([
      {
        project: "regent",
        name: "lead",
        mode: "attached",
        recentTurns: [{ status: "open" }],
        attach: { adapter: true },
        delivering: [{ id: "m1" }],
        ...overrides,
      },
    ]);

  it("counts a delivery taken into a running turn with its adapter connected as in flight", () => {
    expect(stuck({})).toEqual([]);
  });

  it("reports a delivery with no turn running to read it, which an unread delivery alone does not open", () => {
    expect(stuck({ recentTurns: [{ status: "completed" }] })).toEqual([
      { thread: "regent/lead", message: "m1", reason: "no-turn" },
    ]);
  });

  it("reports a delivery whose TUI's adapter has not reconnected", () => {
    expect(stuck({ attach: { adapter: false } })).toEqual([
      { thread: "regent/lead", message: "m1", reason: "no-adapter" },
    ]);
  });

  it("leaves headless Threads to the daemon's own recovery", () => {
    expect(stuck({ mode: "headless", recentTurns: [], attach: null })).toEqual([]);
  });
});
