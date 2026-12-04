/**
 * Delayed Messages (#388): `regent send --after` and `regent_send`'s `after`. The Message waits
 * in the Inbox until its time, then goes as a send at that time would. Driven over the Daemon
 * socket, with fake pi Drivers; the release is an outbox timer, so `drain({ advance: true })`
 * reaches it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write a real config file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { parseAfter } from "../src/headless/operations.ts";
import { tempStateDir } from "./harness.ts";
import { setupMessaging, setupMessagingWith } from "./messagingFixture.ts";

const TEN_MINUTES = Duration.toMillis(Duration.minutes(10));
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("parseAfter", () => {
  it("reads seconds, minutes, hours and days, alone or combined", () => {
    expect(parseAfter("30s")).toBe(30_000);
    expect(parseAfter("10m")).toBe(TEN_MINUTES);
    expect(parseAfter("2h")).toBe(7_200_000);
    expect(parseAfter("1d")).toBe(86_400_000);
    expect(parseAfter("1h30m")).toBe(5_400_000);
  });

  it("refuses anything else, and no time at all", () => {
    for (const text of ["", "10", "m", "10 m", "-5m", "0m", "1.5h", "10x", "m10"]) {
      expect(parseAfter(text)).toBeUndefined();
    }
  });
});

describe("a delayed Message", () => {
  it.effect("is not delivered before its time, and is delivered after", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain, regent } = yield* setupMessaging;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const start = yield* Clock.currentTimeMillis;

      const { sent } = yield* verbs.human.send({
        to: { ref: b.id },
        body: "Check the deploy.",
        afterMs: TEN_MINUTES,
      });
      expect(sent).toMatchObject({
        outcome: "delayed",
        dueAt: iso(start + TEN_MINUTES),
      });
      yield* drain();
      yield* TestClock.adjust(Duration.millis(TEN_MINUTES - 1));
      yield* drain();
      expect(fake.prompts).toEqual([]);
      expect((yield* regent.show(b.id)).inboxCount).toBe(1);

      yield* drain({ advance: true });
      expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(start + TEN_MINUTES);
      expect(fake.prompts).toEqual(["Check the deploy."]);
      expect((yield* regent.show(b.id)).recentMessages[0]).toMatchObject({
        outcome: "woke",
        status: "delivering",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("`regent show` lists it with its due time until it is released", () =>
    Effect.gen(function* () {
      const { verbs, drain, regent, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const linkA = yield* linkOf(yield* wake(a.id));
      const start = yield* Clock.currentTimeMillis;

      const sent = yield* linkA.send({ to: "b", body: "Ping me back.", after: "10m" });
      expect(sent).toEqual({
        isError: false,
        text: expect.stringMatching(
          new RegExp(
            `^Delayed: your Message \\(.+\\) waits in b's Inbox until ${iso(start + TEN_MINUTES)}`,
          ),
        ),
      });
      const shown = yield* regent.show(b.id);
      expect(shown.delayed).toEqual([
        expect.objectContaining({
          sender: "alpha/a",
          body: "Ping me back.",
          outcome: "delayed",
          status: "pending",
          dueAt: iso(start + TEN_MINUTES),
        }),
      ]);

      yield* drain({ advance: true });
      expect((yield* regent.show(b.id)).delayed).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("lets a Thread Wake itself later, and still refuses an immediate self-send", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const processA = yield* wake(a.id);
      const linkA = yield* linkOf(processA);

      expect((yield* linkA.send({ to: "a", body: "Now." })).text).toContain(
        "cannot send a Message to itself",
      );
      const sent = yield* linkA.send({ to: "a", body: "Check CI again.", after: "5m" });
      expect(sent.text).toMatch(/^Delayed:/);
      yield* processA.startTurn;
      yield* processA.endTurn("completed", "Waiting on CI.");
      yield* processA.handled;

      yield* drain({ advance: true });
      expect(fake.prompts).toHaveLength(2);
      expect(fake.prompts[1]).toBe(
        "[regent: You sent yourself this Message earlier, to read now. It is not from the human.]\n\nCheck CI again.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("survives a Daemon restart, and is delivered on time afterwards", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const testScope = yield* Effect.scope;
      const firstScope = yield* Scope.fork(testScope, "sequential");
      const first = yield* setupMessagingWith({}, dirs).pipe(Scope.provide(firstScope));
      const b = (yield* first.verbs.human.create({ where: { project: "alpha" }, name: "b" }))
        .thread;
      const start = yield* Clock.currentTimeMillis;
      yield* first.verbs.human.send({ to: { ref: b.id }, body: "Later.", afterMs: TEN_MINUTES });
      yield* first.drain();
      yield* Scope.close(firstScope, Exit.void);

      const next = yield* setupMessagingWith({}, dirs);
      yield* next.drain();
      expect(next.fake.prompts).toEqual([]);
      yield* next.drain({ advance: true });
      expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(start + TEN_MINUTES);
      expect(next.fake.prompts).toEqual(["Later."]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails when its recipient is archived", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain, regent } = yield* setupMessaging;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      yield* verbs.human.send({ to: { ref: b.id }, body: "Later.", afterMs: TEN_MINUTES });

      yield* regent.archive(b.id);
      yield* drain({ advance: true });

      expect(fake.prompts).toEqual([]);
      expect((yield* regent.show(b.id)).recentMessages[0]).toMatchObject({
        body: "Later.",
        status: "failed",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("waits with a stopped Thread's Inbox, and goes when the human next speaks", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const linkA = yield* linkOf(yield* wake(a.id));
      yield* linkA.send({ to: "b", body: "From a, later.", after: "10m" });
      yield* verbs.human.stop({ thread: { ref: b.id } });

      yield* drain({ advance: true });
      const before = fake.prompts.length;
      expect(fake.prompts.some((prompt) => prompt.includes("From a, later."))).toBe(false);

      yield* verbs.human.send({ to: { ref: b.id }, body: "Carry on." });
      yield* drain();
      expect(fake.prompts).toHaveLength(before + 1);
      expect(fake.prompts.at(-1)).toContain("From a, later.");
      expect(fake.prompts.at(-1)).toContain("Carry on.");
    }).pipe(Effect.scoped),
  );

  it.effect("of the human's waits for him too, if he stops the Thread before its time", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain, regent } = yield* setupMessaging;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      yield* verbs.human.send({ to: { ref: b.id }, body: "Later.", afterMs: TEN_MINUTES });
      yield* verbs.human.stop({ thread: { ref: b.id } });

      yield* drain({ advance: true });
      expect(fake.prompts).toEqual([]);
      expect((yield* regent.show(b.id)).recentMessages[0]).toMatchObject({
        body: "Later.",
        outcome: "queued",
        status: "pending",
      });

      yield* verbs.human.send({ to: { ref: b.id }, body: "Go." });
      yield* drain();
      expect(fake.prompts.at(-1)).toContain("Later.");
      expect(fake.prompts.at(-1)).toContain("Go.");
    }).pipe(Effect.scoped),
  );

  it.effect("is held when its recipient's Wake budget is spent by its time", () =>
    Effect.gen(function* () {
      const fixture = yield* setupMessaging;
      const { fake, verbs, drain, wake, linkOf, regent } = fixture;
      NodeFS.writeFileSync(NodePath.join(fixture.configDir, "config.toml"), "wake_budget = 1\n");
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const linkA = yield* linkOf(yield* wake(a.id));
      const processB = yield* wake(b.id);
      yield* processB.startTurn;
      yield* processB.endTurn("completed");
      yield* processB.handled;

      yield* linkA.send({ to: "b", body: "Later.", after: "10m" });
      // b's one Wake goes to an immediate Message first.
      yield* linkA.send({ to: "b", body: "Now." });
      yield* drain();
      yield* processB.startTurn;
      yield* processB.endTurn("completed");
      yield* processB.handled;
      const prompts = fake.prompts.length;

      yield* drain({ advance: true });
      expect(fake.prompts).toHaveLength(prompts);
      expect((yield* regent.show(b.id)).recentMessages.find((m) => m.body === "Later.")).toEqual(
        expect.objectContaining({ outcome: "held", status: "held" }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("two from one sender keep their order", () =>
    Effect.gen(function* () {
      const { verbs, drain, wake, linkOf } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const linkA = yield* linkOf(yield* wake(a.id));
      const processB = yield* wake(b.id);
      yield* processB.startTurn;
      yield* processB.handled;
      yield* linkA.send({ to: "b", body: "First.", after: "10m" });
      yield* linkA.send({ to: "b", body: "Second.", after: "10m" });

      yield* drain({ advance: true });
      yield* processB.endTurn("completed");
      yield* processB.handled;
      yield* drain();
      const prompt = processB.prompts.at(-1) ?? "";
      expect(prompt).toContain("First.");
      expect(prompt.indexOf("First.")).toBeLessThan(prompt.indexOf("Second."));
    }).pipe(Effect.scoped),
  );
});
