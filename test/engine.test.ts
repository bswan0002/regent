import { describe, expect, it } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Database from "../src/daemon/Database.ts";
import * as Engine from "../src/engine/Engine.ts";
import * as Worker from "../src/engine/Worker.ts";
import { statePaths } from "../src/paths.ts";
import {
  command,
  effect,
  type EffectHandler,
  type Module,
  type ModuleFactory,
  query,
} from "../src/engine/Module.ts";
import { queryOperation } from "../src/engine/Operation.ts";
import { realDeadline } from "./realWait.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { attentionModule } from "../src/attention/AttentionModule.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { makeProbe, PROBE_WATCH_INTERVAL_MS, ProbeCountTwice, ProbeHistory } from "./probe.ts";
import { AttentionList } from "../src/attention/operations.ts";

const bootWithProbe = Effect.gen(function* () {
  const probe = makeProbe();
  const notifier = makeFakeNotifier();
  const stateDir = yield* tempStateDir;
  const daemon = yield* bootDaemon({
    stateDir,
    modules: [probe.module, attentionModule, notifier.module],
  });
  const client = yield* connect(daemon.socketPath);
  return { probe, client, notifier, drain: daemon.drain, stateDir };
});

describe("engine drain", () => {
  it.effect("resolves only once a chained follow-up effect has run", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a", chain: 1 },
      });

      expect(yield* drain()).toBe(2);
      expect(probe.calls.map((call) => call.key)).toEqual(["a", "a"]);
      expect(yield* historyTypes(client, "t-1")).toEqual([
        "probe.started",
        "probe.chained",
        "probe.done",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops at a retry that is not yet due, and with advance runs it at its due time", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a", failTimes: 1 },
      });

      expect(yield* drain()).toBe(1);
      expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started"]);

      expect(yield* drain({ advance: true })).toBe(1);
      const retryDue = probe.calls[0]!.at + 100;
      expect(probe.calls.map((call) => [call.attempt, call.at])).toEqual([
        [1, probe.calls[0]!.at],
        [2, retryDue],
      ]);
      expect(yield* Clock.currentTimeMillis).toBe(retryDue);
      expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.done"]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails at its ceiling for an effect that keeps enqueueing itself, naming it", () =>
    Effect.gen(function* () {
      const { client, drain } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "loop", chain: Number.MAX_SAFE_INTEGER },
      });

      const error = yield* Effect.flip(drain({ maxEffects: 10 }));
      expect(error).toMatchObject({
        _tag: "DrainCeilingReached",
        ceiling: 10,
        effectTypes: ["probe.effect"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("runs a watch again as the same row, and stops advancing once it finds nothing", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      const start = yield* Clock.currentTimeMillis;
      yield* client.send({
        commandId: "w-1",
        type: "probe.watch",
        threadId: "t-1",
        payload: { key: "w", changes: 2 },
      });

      // Two runs pass the next a new payload. The third finds nothing, and no command commits
      // after it, so the drain does not move the clock to a fourth.
      expect(yield* drain({ advance: true })).toBe(3);
      const runs = () => probe.calls.map((call) => [call.effectId, call.attempt, call.at - start]);
      expect(runs()).toEqual([
        ["probe:w-1", 1, PROBE_WATCH_INTERVAL_MS],
        ["probe:w-1", 1, 2 * PROBE_WATCH_INTERVAL_MS],
        ["probe:w-1", 1, 3 * PROBE_WATCH_INTERVAL_MS],
      ]);
      expect(yield* Clock.currentTimeMillis).toBe(start + 3 * PROBE_WATCH_INTERVAL_MS);

      // A command commits, so the watch may find something: the drain runs it once more.
      yield* client.send({
        commandId: "c-1",
        type: "probe.cancel",
        threadId: "t-2",
        payload: {},
      });
      expect(yield* drain({ advance: true })).toBe(1);
      expect(runs().at(-1)).toEqual(["probe:w-1", 1, 4 * PROBE_WATCH_INTERVAL_MS]);
      // Without advance, a watch not yet due runs only once the clock reaches it.
      yield* TestClock.adjust(PROBE_WATCH_INTERVAL_MS);
      expect(yield* drain()).toBe(1);
      expect(runs()).toHaveLength(5);
    }).pipe(Effect.scoped),
  );

  it.effect("with advance, reaches a Thread's later timer past its quiet watch (#443)", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      const start = yield* Clock.currentTimeMillis;
      yield* client.send({
        commandId: "w-1",
        type: "probe.watch",
        threadId: "t-1",
        payload: { key: "w", changes: 0 },
      });
      yield* drain({ advance: true });
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "timer", delayMs: 600_000 },
      });

      // The watch has the lower rowid and is quiet once it has run again, yet the drain moves the
      // clock to the timer. The watch, due first, runs before it.
      yield* drain({ advance: true });
      const timerAt = PROBE_WATCH_INTERVAL_MS + 600_000;
      const runs = probe.calls.map((call) => [call.key, call.at - start]);
      const timer = runs.findIndex(([key]) => key === "timer");
      expect(runs.slice(timer - 1, timer + 1)).toEqual([
        ["w", timerAt],
        ["timer", timerAt],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "counts the effects run since the last drain: none for a command that enqueues none",
    () =>
      Effect.gen(function* () {
        const { client, drain } = yield* bootWithProbe;
        yield* client.send({
          commandId: "c-1",
          type: "probe.start",
          threadId: "t-1",
          payload: { key: "a" },
        });
        expect(yield* drain()).toBe(1);

        yield* client.send({
          commandId: "c-2",
          type: "probe.cancel",
          threadId: "t-1",
          payload: {},
        });
        expect(yield* drain()).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect("with held, returns while the held effect runs, once other Threads' work is done", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "held", hang: true },
      });
      yield* probe.hanging(1);
      // Behind the held effect on its Thread, so it cannot run.
      yield* client.send({
        commandId: "c-2",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "behind" },
      });
      yield* client.send({
        commandId: "c-3",
        type: "probe.start",
        threadId: "t-2",
        payload: { key: "free", chain: 1 },
      });

      expect(yield* drain({ held: 1 })).toBe(2);
      expect(probe.calls.map((call) => call.key)).toEqual(["held", "free", "free"]);
      expect(yield* historyTypes(client, "t-2")).toEqual([
        "probe.started",
        "probe.chained",
        "probe.done",
      ]);
      expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.started"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "past its deadline, fails naming the running effect and the held count, and held: 1 still returns (#674)",
    () =>
      Effect.gen(function* () {
        const { probe, client, drain } = yield* bootWithProbe;
        yield* client.send({
          commandId: "c-1",
          type: "probe.start",
          threadId: "t-1",
          payload: { key: "held", hang: true },
        });
        yield* probe.hanging(1);

        // The test holds the effect but declares no hold, so the drain cannot finish.
        const stalled = yield* Effect.flip(drain({ deadlineMs: 200 }));
        expect(stalled).toMatchObject({
          _tag: "DrainStalled",
          deadlineMs: 200,
          held: 0,
          running: ["probe.effect"],
        });
        expect(stalled.message).toContain("probe.effect");
        expect(stalled.message).toContain("held: 0");

        // Due work on another Thread, which the held drain waits for.
        yield* client.send({
          commandId: "c-2",
          type: "probe.start",
          threadId: "t-2",
          payload: { key: "free", chain: 1 },
        });
        expect(yield* drain({ held: 1 })).toBe(2);
        expect(probe.calls.map((call) => call.key)).toEqual(["held", "free", "free"]);
      }).pipe(Effect.scoped),
  );

  it.effect("with held effects in every slot and work due, dies instead of hanging", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      for (const threadId of ["t-1", "t-2"]) {
        yield* client.send({
          commandId: `hang-${threadId}`,
          type: "probe.start",
          threadId,
          payload: { key: threadId, hang: true },
        });
      }
      yield* probe.hanging(2);
      yield* client.send({
        commandId: "c-3",
        type: "probe.start",
        threadId: "t-3",
        payload: { key: "starved" },
      });

      const exit = yield* Effect.exit(drain({ held: 2 }));
      expect(String(exit)).toContain("Every one of the 2 worker slots runs a held effect");
    }).pipe(Effect.scoped),
  );

  it.effect("runs a timer the clock passed while every slot was reading the outbox (#858)", () =>
    Effect.gen(function* () {
      const timerMs = 600_000;
      const ranAt: Array<number> = [];
      const timerModule: Module = {
        name: "timer",
        commands: {
          "timer.start": command(Schema.Struct({}), () =>
            Effect.succeed({
              effects: [{ id: "timer", type: "timer.effect", payload: {}, delayMs: timerMs }],
            }),
          ),
        },
        effects: {
          "timer.effect": effect(Schema.Struct({}), {
            processBound: false,
            execute: () =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                ranAt.push(now);
              }),
          }),
        },
      };
      const { database } = statePaths(yield* tempStateDir);
      const engine = yield* Engine.make(yield* Database.open(database, () => {}, "crash"), [
        timerModule,
      ]);
      yield* engine.dispatch({ commandId: "c-1", type: "timer.start", payload: {} });
      // The commit's notification, which would wake a slot and hide the lost wakeup.
      yield* engine.outbox.awaitAvailable;

      const slots = 2;
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const asleep = yield* Deferred.make<void>();
      let reads = 0;
      let sleeps = 0;
      const worker = Worker.make(
        {
          ...engine,
          outbox: {
            ...engine.outbox,
            // Only a slot reads without `skip`; the drain passes one.
            nextClaimableAt: (skip) =>
              engine.outbox.nextClaimableAt(skip).pipe(
                Effect.tap(() => {
                  if (skip !== undefined) return Effect.void;
                  reads += 1;
                  return (
                    reads === slots ? Deferred.succeed(reading, undefined) : Effect.void
                  ).pipe(Effect.andThen(Deferred.await(release)));
                }),
              ),
            awaitAvailable: Effect.suspend(() => {
              sleeps += 1;
              return (sleeps === slots ? Deferred.succeed(asleep, undefined) : Effect.void).pipe(
                Effect.andThen(engine.outbox.awaitAvailable),
              );
            }),
          },
        },
        { workerId: "w-1", slots },
      );
      yield* Effect.forkScoped(worker.run);
      yield* Deferred.await(reading);
      yield* TestClock.adjust(timerMs);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(asleep);
      // Due, yet each slot sleeps on a clock that nothing moves again.
      expect(ranAt).toEqual([]);

      const deadline = { ms: 5_000, wait: realDeadline(5_000) };
      expect(yield* worker.drain({ deadline })).toBe(1);
      expect(ranAt).toEqual([timerMs]);
    }).pipe(Effect.scoped),
  );
});

describe("engine idempotency", () => {
  it.effect("returns the first result for a command repeated with the same id, and acts once", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      const command = {
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a" },
      };

      const first = yield* client.send(command);
      const second = yield* client.send(command);

      expect(first).toEqual({ result: { started: "a" }, replayed: false });
      expect(second).toEqual({ result: { started: "a" }, replayed: true });
      expect(yield* drain()).toBe(1);
      expect(probe.calls.map((call) => call.key)).toEqual(["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a reused command id with a different payload", () =>
    Effect.gen(function* () {
      const { client } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a" },
      });

      const reused = yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "b" },
      });
      const otherThread = yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-2",
        payload: { key: "a" },
      });

      expect(reused).toMatchObject({ error: { code: "command_id_conflict" } });
      expect(otherThread).toMatchObject({ error: { code: "command_id_conflict" } });
    }).pipe(Effect.scoped),
  );

  it.effect("treats payloads that differ only in key order as the same command", () =>
    Effect.gen(function* () {
      const { client } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a", failTimes: 0 },
      });
      const retried = yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { failTimes: 0, key: "a" },
      });
      expect(retried).toMatchObject({ replayed: true });
    }).pipe(Effect.scoped),
  );

  it.effect("replays a rejected command as the same rejection", () =>
    Effect.gen(function* () {
      const { client } = yield* bootWithProbe;
      const command = {
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "reject-me" },
      };

      const first = yield* client.send(command);
      const second = yield* client.send(command);

      expect(first).toEqual({
        error: { code: "rejected", message: "Probe reject-me is refused." },
      });
      expect(second).toEqual(first);
    }).pipe(Effect.scoped),
  );

  it.effect("reports unknown commands and invalid payloads without recording them", () =>
    Effect.gen(function* () {
      const { client } = yield* bootWithProbe;
      const unknown = yield* client.send({ commandId: "c-1", type: "probe.nope", payload: {} });
      const invalid = yield* client.send({
        commandId: "c-2",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: 7 },
      });
      const fixed = yield* client.send({
        commandId: "c-2",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a" },
      });

      expect(unknown).toMatchObject({ error: { code: "unknown_command" } });
      expect(invalid).toMatchObject({ error: { code: "invalid_payload" } });
      expect(fixed).toMatchObject({ replayed: false });
    }).pipe(Effect.scoped),
  );
});

describe("engine effects", () => {
  it.effect(
    "runs an effect only after its command commits, and reports the outcome as a command",
    () =>
      Effect.gen(function* () {
        const { probe, client, drain } = yield* bootWithProbe;
        yield* client.send({
          commandId: "c-1",
          type: "probe.start",
          threadId: "t-1",
          payload: { key: "a" },
        });

        yield* drain();
        expect(probe.calls).toHaveLength(1);
        expect(probe.calls[0]).toMatchObject({ key: "a", attempt: 1, sawCommit: true });
        expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.done"]);
      }).pipe(Effect.scoped),
  );

  it.effect("never runs the effects of a command whose transaction rolled back", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      const failed = yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a", poison: true },
      });
      expect(failed).toMatchObject({ error: { code: "internal" } });

      expect(yield* drain({ advance: true })).toBe(0);
      expect(probe.calls).toEqual([]);
      expect(yield* historyTypes(client, "t-1")).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("engine retries and cancellation", () => {
  it.effect(
    "retries a failing effect with backoff up to the limit, then raises an attention item",
    () =>
      Effect.gen(function* () {
        const { probe, client, notifier, drain } = yield* bootWithProbe;
        yield* client.send({
          commandId: "c-1",
          type: "probe.start",
          threadId: "t-1",
          payload: { key: "a", failTimes: 99 },
        });

        yield* drain({ advance: true });
        const gaps = probe.calls.slice(1).map((call, i) => call.at - probe.calls[i]!.at);
        expect(probe.calls.map((call) => call.attempt)).toEqual([1, 2, 3, 4, 5]);
        expect(gaps).toEqual([100, 200, 400, 800]);
        expect(yield* historyTypes(client, "t-1")).toEqual([
          "probe.started",
          "effect.failed",
          "attention.opened",
        ]);
        const notified = yield* notifier.next;
        expect(notified).toMatchObject({ kind: "effect-failed", threadId: "t-1" });
        expect(yield* client.query(AttentionList, {})).toMatchObject({
          items: [{ id: notified.id, kind: "effect-failed", resolvedAt: null }],
        });
        const events = yield* client.query(ProbeHistory, { threadId: "t-1" });
        expect(events[1]?.payload).toMatchObject({
          effectId: "probe:c-1",
          effectType: "probe.effect",
          attempts: 5,
        });

        yield* TestClock.adjust("10 minutes");
        expect(yield* drain({ advance: true })).toBe(0);
        expect(probe.calls).toHaveLength(5);
      }).pipe(Effect.scoped),
  );

  it.effect("holds a Thread's later effects behind one waiting to retry", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "a", failTimes: 1 },
      });
      yield* drain();
      yield* client.send({
        commandId: "c-2",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "b" },
      });
      yield* client.send({
        commandId: "c-3",
        type: "probe.start",
        threadId: "t-2",
        payload: { key: "other" },
      });

      yield* drain();
      expect(probe.calls.map((call) => call.key)).toEqual(["a", "other"]);

      yield* drain({ advance: true });
      expect(probe.calls.map((call) => call.key)).toEqual(["a", "other", "a", "b"]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a timer when it is due, without holding back the Thread's later effects", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      const start = yield* Clock.currentTimeMillis;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "timer", delayMs: 600_000 },
      });
      yield* client.send({
        commandId: "c-2",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "after" },
      });
      yield* drain();
      expect(probe.calls.map((call) => call.key)).toEqual(["after"]);

      yield* drain({ advance: true });
      expect(probe.calls.map((call) => [call.key, call.at - start])).toEqual([
        ["after", 0],
        ["timer", 600_000],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "cancels a Thread's pending effects in the command's transaction, and no other Thread's",
    () =>
      Effect.gen(function* () {
        const { probe, client, drain } = yield* bootWithProbe;
        yield* client.send({
          commandId: "c-1",
          type: "probe.start",
          threadId: "t-1",
          payload: { key: "a", failTimes: 99 },
        });
        yield* client.send({
          commandId: "c-2",
          type: "probe.start",
          threadId: "t-2",
          payload: { key: "b", failTimes: 1 },
        });
        yield* drain();
        expect(probe.calls).toHaveLength(2);

        yield* client.send({
          commandId: "c-3",
          type: "probe.cancel",
          threadId: "t-1",
          payload: {},
        });
        yield* drain({ advance: true });

        expect(probe.calls.filter((call) => call.key === "a")).toHaveLength(1);
        expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.cancelled"]);
        expect(yield* historyTypes(client, "t-2")).toEqual(["probe.started", "probe.done"]);
      }).pipe(Effect.scoped),
  );
});

describe("engine storage", () => {
  // `regent show` read a crashed process's lease beside the attach its exit had ended (#193).
  it.effect(
    "answers a query from one snapshot, even when a command commits between its reads",
    () =>
      Effect.gen(function* () {
        const { probe, client } = yield* bootWithProbe;
        const read = yield* Effect.forkChild(client.query(ProbeCountTwice, { threadId: "t-1" }));
        yield* Deferred.await(probe.between.read);
        yield* client.send({
          commandId: "c-1",
          type: "probe.start",
          threadId: "t-1",
          payload: { key: "a" },
        });
        yield* Deferred.succeed(probe.between.resume, undefined);
        expect(yield* Fiber.join(read)).toEqual({ first: 0, second: 0 });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "decides from one snapshot, even when another Thread's command commits between its reads",
    () =>
      Effect.gen(function* () {
        const { probe, client, stateDir } = yield* bootWithProbe;
        const decide = yield* Effect.forkChild(
          client.send({
            commandId: "c-1",
            type: "probe.decide-twice",
            threadId: "t-1",
            payload: { otherThreadId: "t-2" },
          }),
        );
        yield* Deferred.await(probe.deciding.read);
        // Another Thread's lock, so only the database orders it against the decision.
        const other = yield* Effect.forkChild(
          client.send({
            commandId: "c-2",
            type: "probe.start",
            threadId: "t-2",
            payload: { key: "a" },
          }),
        );
        // The decision holds the write lock between its reads, so no other writer can commit.
        const outside = new NodeSqlite.DatabaseSync(statePaths(stateDir).database);
        expect(() => outside.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
        outside.close();
        yield* Deferred.succeed(probe.deciding.resume, undefined);
        expect(yield* Fiber.join(decide)).toEqual({
          result: { first: 0, second: 0 },
          replayed: false,
        });
        expect(yield* Fiber.join(other)).toMatchObject({ replayed: false });
      }).pipe(Effect.scoped),
  );

  it.live("keeps answering the socket while a write waits on another process's database lock", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const probe = makeProbe();
      const daemon = yield* bootDaemon({ stateDir, modules: [probe.module] });
      const client = yield* connect(daemon.socketPath);
      // The user's sqlite3 shell, say, holding the write lock.
      const outside = new NodeSqlite.DatabaseSync(statePaths(stateDir).database);
      outside.exec("BEGIN IMMEDIATE");

      const write = yield* Effect.forkChild(
        client.send({
          commandId: "c-1",
          type: "probe.start",
          threadId: "t-1",
          payload: { key: "a" },
        }),
      );
      // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the dispatch blocks on SQLite's lock in the writer thread, which signals nothing to wait on.
      yield* Effect.sleep("100 millis");
      const started = yield* Clock.currentTimeMillis;
      const status = yield* client.status;
      const statusMs = (yield* Clock.currentTimeMillis) - started;
      const writePending = write.pollUnsafe() === undefined;
      outside.exec("ROLLBACK");
      outside.close();

      expect(status).toMatchObject({ type: "status" });
      expect(statusMs).toBeLessThan(500);
      expect(writePending).toBe(true);
      expect(yield* Fiber.join(write)).toMatchObject({ replayed: false });
    }).pipe(Effect.scoped),
  );
});

describe("engine cancellation within one command", () => {
  it.effect("a command that cancels the Thread's effects keeps the ones it enqueues itself", () =>
    Effect.gen(function* () {
      const { probe, client, drain } = yield* bootWithProbe;
      yield* client.send({
        commandId: "c-1",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "old", failTimes: 99 },
      });
      yield* drain();

      yield* client.send({
        commandId: "c-2",
        type: "probe.start",
        threadId: "t-1",
        payload: { key: "new", cancelOthers: true },
      });

      yield* drain({ advance: true });
      expect(probe.calls.map((call) => call.key)).toEqual(["old", "new"]);
      expect(yield* historyTypes(client, "t-1")).toEqual([
        "probe.started",
        "probe.started",
        "probe.done",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("engine recovery", () => {
  it.effect(
    "settles a re-run effect whose outcome was already reported before the daemon died",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* tempStateDir;
        const before = makeProbe();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const daemon = yield* bootDaemon({ stateDir, modules: [before.module] });
            const client = yield* connect(daemon.socketPath);
            yield* client.send({
              commandId: "c-1",
              type: "probe.start",
              threadId: "t-1",
              payload: { key: "a" },
            });
            yield* daemon.drain();
            expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.done"]);
          }),
        );
        // The daemon died after the effect's report committed but before the effect was settled.
        const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database);
        db.prepare("UPDATE effect_outbox SET status = 'running' WHERE effect_id = ?").run(
          "probe:c-1",
        );
        db.close();

        const after = makeProbe();
        const daemon = yield* bootDaemon({ stateDir, modules: [after.module] });
        const client = yield* connect(daemon.socketPath);
        yield* daemon.drain({ advance: true });

        expect(after.calls).toHaveLength(1);
        expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.done"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "after a restart, re-runs a replay-safe effect that was running when the daemon stopped",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* tempStateDir;
        const before = makeProbe();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const daemon = yield* bootDaemon({ stateDir, modules: [before.module] });
            const client = yield* connect(daemon.socketPath);
            yield* client.send({
              commandId: "c-1",
              type: "probe.start",
              threadId: "t-1",
              payload: { key: "a", hang: true },
            });
            yield* Deferred.await(before.hung);
          }),
        );

        const after = makeProbe();
        const daemon = yield* bootDaemon({ stateDir, modules: [after.module] });
        const client = yield* connect(daemon.socketPath);
        yield* daemon.drain();
        expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.done"]);
        expect(after.calls.map((call) => [call.key, call.attempt])).toEqual([["a", 2]]);
      }).pipe(Effect.scoped),
  );

  it.effect("after a restart, requeues replay-safe effects and cancels process-bound ones", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const before = makeProbe();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const daemon = yield* bootDaemon({ stateDir, modules: [before.module] });
          const client = yield* connect(daemon.socketPath);
          yield* client.send({
            commandId: "c-1",
            type: "probe.start",
            threadId: "t-1",
            payload: { key: "safe", failTimes: 1 },
          });
          yield* client.send({
            commandId: "c-2",
            type: "probe.start",
            threadId: "t-2",
            payload: { key: "bound", failTimes: 1, processBound: true },
          });
          yield* daemon.drain();
          expect(before.calls).toHaveLength(2);
        }),
      );

      const after = makeProbe();
      const daemon = yield* bootDaemon({ stateDir, modules: [after.module] });
      const client = yield* connect(daemon.socketPath);
      yield* daemon.drain({ advance: true });

      expect(after.calls.map((call) => call.key)).toEqual(["safe"]);
      expect(yield* historyTypes(client, "t-1")).toEqual(["probe.started", "probe.done"]);
      expect(yield* historyTypes(client, "t-2")).toEqual(["probe.started"]);
    }).pipe(Effect.scoped),
  );
});

type Client = Effect.Success<typeof bootWithProbe>["client"];

const historyTypes = (client: Client, threadId: string) =>
  client
    .query(ProbeHistory, { threadId })
    .pipe(Effect.map((events) => events.map((event) => event.type)));

describe("an attach's or an archive's cancel", () => {
  const SpareStatuses = queryOperation("spare.statuses", {
    input: Schema.Struct({}),
    result: Schema.Array(Schema.Struct({ type: Schema.String, status: Schema.String })),
  });
  /** Three timers that stay pending: one outlives an attach, one an archive, one neither. */
  const spareModule: ModuleFactory = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const timer = (outlives: EffectHandler["outlives"]) =>
      effect(Schema.Struct({}), {
        processBound: false,
        ...(outlives === undefined ? {} : { outlives }),
        execute: () => Effect.void,
      });
    return {
      name: "spare",
      commands: {
        "spare.enqueue": command(Schema.Struct({}), ({ commandId }) =>
          Effect.succeed({
            effects: ["spare.attach", "spare.archive", "spare.neither"].map((type) => ({
              id: `${type}:${commandId}`,
              type,
              payload: {},
              delayMs: 60_000,
            })),
          }),
        ),
        "spare.cancel": command(
          Schema.Struct({ occasion: Schema.Literals(["attach", "archive"]) }),
          ({ payload }) =>
            Effect.succeed({
              cancelPendingEffects: { reason: "Probe.", spareWhatOutlives: payload.occasion },
            }),
        ),
      },
      effects: {
        "spare.attach": timer({ attach: "Probe." }),
        "spare.archive": timer({ archive: "Probe." }),
        "spare.neither": timer(undefined),
      },
      queries: {
        "spare.statuses": query(
          SpareStatuses,
          () =>
            sql<{ readonly type: string; readonly status: string }>`
            SELECT effect_type AS type, status FROM effect_outbox ORDER BY effect_type
          `,
        ),
      },
    };
  });

  it.effect.each([
    ["attach", "spare.attach"],
    ["archive", "spare.archive"],
  ] as const)("by %s spares only the effect types that outlive it", ([occasion, spared]) =>
    Effect.gen(function* () {
      const daemon = yield* bootDaemon({ stateDir: yield* tempStateDir, modules: [spareModule] });
      const client = yield* connect(daemon.socketPath);
      yield* client.send({
        commandId: "c-1",
        type: "spare.enqueue",
        threadId: "t-1",
        payload: {},
      });
      yield* client.send({
        commandId: "c-2",
        type: "spare.cancel",
        threadId: "t-1",
        payload: { occasion },
      });
      yield* daemon.drain();

      const statuses = yield* client.query(SpareStatuses, {});
      expect(statuses.filter((row) => row.status !== "cancelled").map((row) => row.type)).toEqual([
        spared,
      ]);
    }).pipe(Effect.scoped),
  );
});
