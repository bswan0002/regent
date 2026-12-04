/**
 * A drain while the test holds an effect running on purpose (#307): the fake driver's `steered`
 * and `interrupted` say the held effect has reached the process, and `drain({ held })` then waits
 * for every other Thread's work. Driven over the daemon socket, with a fake pi driver.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { delivering } from "./driverContract.ts";
import { type FakeDriverOptions, makeFakeDriver } from "./fakeDriver.ts";
import { makeWorld } from "./world.ts";

const MODEL = "openai-codex/gpt-6.2-sol";

/** Thread `held`, in a turn, and an idle Thread `free`. */
const twoThreads = (options: FakeDriverOptions) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n` },
      pi: options,
      drivers: ({ pi }) => ({ pi: pi.driver }),
    });
    const create = (name: string) =>
      world.verbs.human
        .create({ where: { project: "alpha" }, name })
        .pipe(Effect.map((created) => created.thread));
    const held = yield* create("held");
    const free = yield* create("free");
    yield* world.verbs.human.send({ to: { ref: held.id }, body: "First task." });
    yield* world.drain();
    const process = world.pi.processes.find((p) => p.spec.threadId === held.id)!;
    yield* process.startTurn;
    yield* process.handled;
    yield* world.drain();
    return { world, held, free, process };
  });

describe("a drain with held effects", () => {
  it.effect("runs other Threads' work while a steer is held, then all of it once released", () =>
    Effect.gen(function* () {
      const { world, held, free, process } = yield* twoThreads({ echoSteersEarly: true });
      yield* world.verbs.human.send({ to: { ref: held.id }, body: "Steer.", mode: "steer" });
      yield* process.steered(1);
      expect(process.steers.map((steer) => steer.text)).toEqual(["Steer."]);

      yield* world.verbs.human.send({ to: { ref: free.id }, body: "Wake up." });
      yield* world.drain({ held: 1 });
      const woken = world.pi.processes.find((p) => p.spec.threadId === free.id);
      expect(woken?.prompts).toEqual(["Wake up."]);

      yield* process.releaseSteer;
      yield* process.handled;
      yield* world.drain();
      expect(yield* world.regent.messages(held.id)).toContainEqual([
        "Steer.",
        "steered",
        "delivered",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("waits on a held interrupt's milestone, and runs other Threads' work meanwhile", () =>
    Effect.gen(function* () {
      const { world, held, free, process } = yield* twoThreads({ holdInterrupts: true });
      yield* world.verbs.human.send({ to: { ref: held.id }, body: "Urgent.", mode: "interrupt" });
      yield* process.interrupted(1);
      expect(process.interrupts).toBe(1);

      yield* world.verbs.human.send({ to: { ref: free.id }, body: "Wake up." });
      yield* world.drain({ held: 1 });
      const woken = world.pi.processes.find((p) => p.spec.threadId === free.id);
      expect(woken?.prompts).toEqual(["Wake up."]);
      expect(process.stopRequested).toBe(false);

      yield* process.ackInterrupt;
      yield* process.endTurn("interrupted");
      yield* process.handled;
      yield* world.drain();
      expect(process.prompts).toEqual(["First task.", "Urgent."]);
    }).pipe(Effect.scoped),
  );

  it.effect("waits on a held stop's milestone, which gives the time regent asked", () =>
    Effect.gen(function* () {
      const { world, held, process } = yield* twoThreads({ holdStops: true });
      yield* process.endTurn("completed", "Done.");
      yield* process.handled;
      yield* world.drain();
      const archiving = yield* Effect.forkScoped(world.regent.archive(held.id));
      const asked = yield* process.stopRequest;
      expect(asked).toBe(yield* Clock.currentTimeMillis);
      expect(process.exited).toBe(false);

      yield* process.exit(0);
      yield* Fiber.join(archiving);
      yield* world.drain();
      expect((yield* world.regent.show(held.id)).archivedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );
});

describe("the fake driver's steered", () => {
  it.effect(
    "under echoSteersEarly, resolves once the echo is emitted, so handled waits for it",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeDriver({ echoSteersEarly: true });
        const spawned = yield* fake.driver.start({
          threadId: "t-1",
          cwd: "/",
          model: undefined,
          permissionMode: "manual",
          sessionRef: undefined,
          mustResume: false,
          env: {},
          launchArgs: [],
        });
        const process = fake.processes[0]!;
        yield* Effect.forkScoped(spawned.steer(delivering("Steer.")));
        yield* process.steered(1);

        // Nothing has pulled the echo yet, so the Supervisor would not have handled it.
        // Started at once, so it reads which event is the last before the steer can go on.
        const handled = yield* Effect.forkScoped(process.handled, { startImmediately: true });
        expect(handled.pollUnsafe()).toBeUndefined();
        // Pulling it, as the Supervisor's pump does, handles it.
        const pulled: Array<unknown> = [];
        yield* spawned.events.pipe(
          Stream.runForEach((event) => Effect.sync(() => pulled.push(event))),
          Effect.forkScoped,
        );
        yield* Fiber.join(handled);
        expect(pulled).toEqual([{ type: "steer-read", ref: process.steers[0]!.ref }]);
        yield* process.releaseSteer;
      }).pipe(Effect.scoped),
  );
});
