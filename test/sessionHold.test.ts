/**
 * A session on hold (#634): only the user's Message ends it. A Thread's lost session that may
 * still be live holds the Thread (#14); a continuation planned meanwhile, such as the usage-limit
 * resume (#421), waits in its inbox for the user, and no later start replaces the held session
 * by itself. Driven over the daemon socket, with pi Threads on the fake driver.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { setupMessaging } from "./messagingFixture.ts";

const TWO_HOURS = 2 * 60 * 60_000;

/**
 * A Thread whose last turn failed at its account's usage limit, which resets two hours from now,
 * and whose process then exited. The user's Message gets past the pause, but its start finds the
 * session lost and written just now, so the Thread is on hold.
 */
const heldWhilePaused = Effect.gen(function* () {
  const fixture = yield* setupMessaging;
  const { fake, regent, verbs, wake, drain } = fixture;
  const thread = (yield* verbs.human.create({ where: { project: "alpha" }, name: "worker" }))
    .thread;
  const first = yield* wake(thread.id);
  yield* first.startTurn;
  const resetsAt = (yield* Clock.currentTimeMillis) + TWO_HOURS;
  yield* first.endTurn("failed", "You've hit your limit.", {
    class: "usage-limit",
    resetsAt,
    label: "rate_limit",
  });
  yield* first.handled;
  yield* first.exit(0);
  yield* first.released;
  yield* drain();
  expect((yield* regent.show(thread.id)).paused).toBeDefined();

  fake.loseSession(first.sessionRef, yield* Clock.currentTimeMillis);
  yield* verbs.human.send({ to: { ref: thread.id }, body: "Carry on." });
  yield* drain();
  expect((yield* regent.show(thread.id)).session).toEqual({
    current: first.sessionRef,
    superseded: [],
    held: true,
  });
  expect((yield* regent.attention()).map((item) => item.kind)).toEqual([
    "usage-limit",
    "session-held",
  ]);
  expect(fake.processes).toHaveLength(1);
  expect(fake.lostStarts).toEqual([first.sessionRef]);
  return { ...fixture, thread, first, resetsAt };
});

describe("a session on hold", () => {
  it.effect(
    "gets no continuation when its account's pause lifts, until the user's Message releases it",
    () =>
      Effect.gen(function* () {
        const { fake, regent, verbs, drain, thread, first, resetsAt } = yield* heldWhilePaused;

        yield* drain({ advance: true });

        expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(resetsAt);
        // Nothing tried to start the Thread: the continuation waits for the user.
        expect(fake.lostStarts).toEqual([first.sessionRef]);
        expect(fake.processes).toHaveLength(1);
        const held = yield* regent.show(thread.id);
        expect(held.paused).toBeUndefined();
        expect(held.session).toEqual({ current: first.sessionRef, superseded: [], held: true });
        expect(held.recentMessages[0]).toMatchObject({
          sender: "regent",
          body: expect.stringContaining("usage limit"),
          outcome: "held",
          status: "pending",
        });

        // The user's word replaces the session, and the continuation goes out with their Messages.
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Nothing else uses it." });
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        const [prompt] = fake.latest.prompts;
        expect(prompt).toContain("could not be resumed");
        expect(prompt).toContain("Carry on.");
        expect(prompt).toContain("Your account hit its usage limit");
        expect(prompt).toContain("Nothing else uses it.");
        expect((yield* regent.show(thread.id)).session).toEqual({
          current: fake.latest.sessionRef,
          superseded: [first.sessionRef],
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "stays on hold when a delivery starts on it after five minutes, with no second item",
    () =>
      Effect.gen(function* () {
        const { fake, regent, drain, thread, first } = yield* heldWhilePaused;

        // The pause lifts two hours on, long after the session file last changed.
        yield* drain({ advance: true });

        expect(fake.processes).toHaveLength(1);
        expect((yield* regent.show(thread.id)).session).toEqual({
          current: first.sessionRef,
          superseded: [],
          held: true,
        });
        expect((yield* regent.attention()).map((item) => item.kind)).toEqual(["session-held"]);
      }).pipe(Effect.scoped),
  );
});
