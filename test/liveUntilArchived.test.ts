/**
 * A Thread is live until it is archived (#891): a replied child stays in every list and counts
 * against its parent's limit. Fake pi drivers play every Thread, over the daemon socket and the
 * CLI. The upgrade test gives the daemon a database from a build that had settled Threads.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The upgrade test edits a stopped daemon's database, as an older build left it.
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { statePaths } from "../src/paths.ts";
import { makeCli } from "./cliInProcess.ts";
import { type CreateFixture, piTurn, setupCreate } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";

/** lead, idle, with a child kid that has replied and is idle too. */
const leadAndKid = (fixture: CreateFixture) =>
  Effect.gen(function* () {
    const { world, regent } = fixture;
    const lead = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
      .thread;
    const leadProcess = yield* world.wake(world.pi, lead.id);
    const link = yield* world.linkOf(leadProcess);
    yield* piTurn(leadProcess, "Ready.");
    yield* world.drain();
    expect((yield* link.create({ task: "Check it.", name: "kid" })).isError).toBe(false);
    yield* world.drain();
    const kid = yield* regent.show("kid");
    yield* piTurn(yield* world.processOf(world.pi, kid.id), "Checked.");
    yield* world.drain();
    yield* piTurn(leadProcess, "Noted.");
    yield* world.drain();
    return { lead, link, kid };
  });

const names = (fixture: CreateFixture) =>
  fixture.regent.list().pipe(Effect.map((threads) => threads.map((thread) => thread.name)));

describe("a child that has replied", () => {
  it.effect("stays listed and counts against max_live_children until it is archived", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ project: "max_live_children = 1" });
      const { link, kid } = yield* leadAndKid(fixture);
      expect(yield* names(fixture)).toEqual(["lead", "kid"]);
      expect((yield* link.threads).text).toContain("- kid");

      const refused = yield* link.create({ task: "Two." });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(
        "already have 1 live children (kid). Archive finished children (`regent archive <name>`) to make room.",
      );

      yield* fixture.world.regent.archive(kid.id);
      yield* fixture.world.drain();
      expect(yield* names(fixture)).toEqual(["lead"]);
      const second = yield* link.create({ task: "Two.", name: "second" });
      expect(second.isError, second.text).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("takes a Message while live, refuses one once archived, and takes one unarchived", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { kid } = yield* leadAndKid(fixture);
      const { world } = fixture;
      const send = (body: string) => world.verbs.human.send({ to: { ref: kid.id }, body });
      yield* send("One more thing.");
      yield* world.drain();
      const process = yield* world.processOf(world.pi, kid.id);
      expect(process.prompts.at(-1)).toContain("One more thing.");
      yield* piTurn(process, "Done.");
      yield* world.drain();

      yield* world.regent.archive(kid.id);
      yield* world.drain();
      expect(String(yield* Effect.flip(send("Too late.")))).toContain("is archived");
      // The refused Message did not bring it back.
      expect((yield* fixture.regent.show(kid.id)).archivedAt).not.toBeNull();

      yield* world.verbs.human.unarchive({ thread: { ref: kid.id } });
      yield* send("Welcome back.");
      yield* world.drain();
      const resumed = yield* world.processOf(world.pi, kid.id);
      expect(resumed.prompts.at(-1)).toContain("Welcome back.");
    }).pipe(Effect.scoped),
  );
});

describe("the CLI", () => {
  it.effect("has no settle, unsettle, or list --settled, and lists a replied child", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      yield* leadAndKid(fixture);
      const { run } = makeCli(fixture.world);
      const cli = (...args: ReadonlyArray<string>) => run(args, { cwd: fixture.alpha });
      for (const args of [
        ["settle", "kid"],
        ["unsettle", "kid"],
        ["list", "--settled"],
      ]) {
        expect((yield* cli(...args)).code, args.join(" ")).not.toBe(0);
      }
      expect((yield* cli("list")).stdout).toMatch(/^kid\s+alpha\s+pi\s+headless\s/m);
      const json = JSON.parse((yield* cli("list", "--json")).stdout);
      expect(json).not.toHaveProperty("settledHidden");
      for (const thread of json.threads) expect(thread).not.toHaveProperty("settledAt");
    }).pipe(Effect.scoped),
  );
});

/** Puts a stopped daemon's database back to migration 54, with `kid` settled and `old` archived while settled. */
const asBefore55 = (stateDir: string, kid: string, old: string) => {
  const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database);
  try {
    db.exec("ALTER TABLE threads ADD COLUMN settled_at INTEGER");
    db.exec("ALTER TABLE messages DROP COLUMN mentions"); // 56
    db.exec("ALTER TABLE deliveries DROP COLUMN input_id"); // 57
    db.exec("ALTER TABLE deliveries DROP COLUMN skill_loaded");
    db.exec("ALTER TABLE threads DROP COLUMN position"); // 58
    db.exec("ALTER TABLE deliveries DROP COLUMN sent_checkpoint"); // 59
    db.exec("ALTER TABLE leases DROP COLUMN session_role"); // 60
    db.exec("DROP TABLE pull_request_links"); // 61
    db.exec("DELETE FROM regent_migrations WHERE migration_id >= 55");
    db.prepare("UPDATE threads SET settled_at = 7 WHERE thread_id IN (?, ?)").run(kid, old);
    const event = db.prepare(
      "INSERT INTO events (command_id, thread_id, event_type, payload_json, occurred_at) VALUES ('old', ?, ?, ?, 7)",
    );
    event.run(kid, "thread.settled", "{}");
    const ran = { event: "post-settle", name: "tidy", source: "config.toml", threadId: kid };
    event.run(kid, "hook.finished", JSON.stringify({ ...ran, label: "alpha:kid", ok: true }));
    const effect = db.prepare(
      "INSERT INTO effect_outbox (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at) VALUES (?, 'old', ?, ?, ?, ?, 0, 0, 0)",
    );
    const unsettle = JSON.stringify({ threadId: kid, settledAt: 7 });
    effect.run("old-unsettle", null, "thread.unsettle-on-delivery", unsettle, "pending");
    const hook = { ...ran, argv: ["tidy"], depth: 0, chain: [], label: "alpha:kid" };
    effect.run("old-hook", `hooks:${kid}`, "hook.run", JSON.stringify(hook), "running");
  } finally {
    db.close();
  }
};

const readDatabase = (stateDir: string, query: string) => {
  const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database, { readOnly: true });
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
};

describe("an upgrade from a build that had settled Threads", () => {
  it.effect("makes a settled Thread an ordinary live one, across restarts", () =>
    Effect.gen(function* () {
      const dirs = {
        root: yield* tempStateDir,
        stateDir: yield* tempStateDir,
        project: "max_live_children = 1",
      };
      const boot = Effect.gen(function* () {
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const fixture = yield* setupCreate(dirs).pipe(Scope.provide(scope));
        return { fixture, stop: Scope.close(scope, Exit.void) };
      });

      const first = yield* boot;
      const { lead, kid } = yield* leadAndKid(first.fixture);
      const old = (yield* first.fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "old",
      })).thread;
      yield* first.fixture.world.regent.archive(old.id);
      yield* first.fixture.world.drain();
      yield* first.stop;
      asBefore55(dirs.stateDir, kid.id, old.id);

      const upgraded = yield* boot;
      const { world, regent } = upgraded.fixture;
      yield* world.drain();
      expect(yield* names(upgraded.fixture)).toEqual(["lead", "kid"]);
      const shown = yield* regent.show("kid");
      expect(shown).toMatchObject({ id: kid.id, parent: lead.id, archivedAt: null });
      expect(shown.workspace).toEqual(kid.workspace);
      // Its old hook run still shows, though the event is gone.
      expect(shown.recentHookRuns).toMatchObject([{ event: "post-settle", hook: "tidy" }]);
      // What the old build left to run neither ran nor raised an item.
      expect(world.hooks.runs).toEqual([]);
      expect((yield* world.query("attention.list", {})).items).toEqual([]);
      const left =
        "SELECT status FROM effect_outbox WHERE effect_id IN ('old-unsettle', 'old-hook')";
      expect(readDatabase(dirs.stateDir, left)).toEqual([
        { status: "cancelled" },
        { status: "cancelled" },
      ]);
      const history = "SELECT occurred_at FROM events WHERE event_type = 'thread.settled'";
      expect(readDatabase(dirs.stateDir, history)).toEqual([{ occurred_at: 7 }]);

      yield* world.verbs.human.unarchive({ thread: { ref: old.id } });
      expect((yield* regent.show("old")).archivedAt).toBeNull();
      yield* upgraded.stop;

      // A second start has nothing left to migrate.
      const restarted = yield* boot;
      expect(yield* names(restarted.fixture)).toEqual(["lead", "kid", "old"]);
      yield* restarted.fixture.world.verbs.human.send({ to: { ref: lead.id }, body: "Go on." });
      yield* restarted.fixture.world.drain();
      const leadProcess = yield* restarted.fixture.world.processOf(
        restarted.fixture.world.pi,
        lead.id,
      );
      const link = yield* restarted.fixture.world.linkOf(leadProcess);
      const refused = yield* link.create({ task: "Two." });
      expect(refused.text).toContain("1 live children (kid)");
    }).pipe(Effect.scoped),
  );
});
