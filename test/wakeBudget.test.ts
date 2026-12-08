/**
 * The Wake budget (ticket #7), driven over the daemon socket as the CLI and the adapters drive
 * it, with fake pi drivers playing the harnesses. The budget is 2 here, so a loop runs out fast.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write a real config file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { allot } from "../src/headless/wakeBudget.ts";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { setupMessagingWith } from "./messagingFixture.ts";

const withBudget = (size: number, piOptions: FakeDriverOptions = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupMessagingWith(piOptions);
    NodeFS.writeFileSync(
      NodePath.join(fixture.configDir, "config.toml"),
      `wake_budget = ${size}\n`,
    );
    return fixture;
  });

/** a with a process to send from, and b idle with a process of its own. */
const pairWith = (size: number, piOptions: FakeDriverOptions = {}) =>
  Effect.gen(function* () {
    const fixture = yield* withBudget(size, piOptions);
    const { verbs, wake, linkOf, drain } = fixture;
    const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
    const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
    const processA = yield* wake(a.id);
    const processB = yield* wake(b.id);
    yield* processB.startTurn;
    yield* processB.endTurn("completed");
    yield* processB.handled;
    const linkA = yield* linkOf(processA);
    /** a's Message to b; b runs the turn it wakes, if it wakes. */
    const fromA = (body: string) => linkA.send({ to: "b", body });
    /** a's Message to b, which wakes b: its prompt ends with the Message. */
    const fromAWoken = (body: string) =>
      Effect.gen(function* () {
        yield* fromA(body);
        yield* drain();
        expect(processB.prompts.at(-1)?.endsWith(body)).toBe(true);
      });
    const finishTurn = Effect.gen(function* () {
      yield* processB.startTurn;
      yield* processB.endTurn("completed");
      yield* processB.handled;
    });
    return { ...fixture, a, b, processA, processB, linkA, fromA, fromAWoken, finishTurn };
  });
const pair = pairWith(2);

describe("the Wake budget", () => {
  it.effect("each wake by an unsolicited Message spends one; human's never do", () =>
    Effect.gen(function* () {
      const { regent, b, processB, fromA, finishTurn, drain } = yield* pair;
      // b's first turn came from the user's Message and spent nothing.
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 2, wakeBudget: 2 });

      expect((yield* fromA("one")).text).toMatch(/^Delivered/);
      yield* drain();
      expect(processB.prompts).toHaveLength(2);
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 1 });
      // A regent-delivered turn does not reset the budget.
      yield* finishTurn;
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 1 });

      expect((yield* fromA("two")).text).toMatch(/^Delivered/);
      yield* drain();
      expect(processB.prompts).toHaveLength(3);
      yield* finishTurn;
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a spent budget holds Messages in the inbox and raises exactly one attention item",
    () =>
      Effect.gen(function* () {
        const { regent, b, processB, fromA, finishTurn, notifier, drain, fromAWoken } = yield* pair;
        for (const body of ["one", "two"]) {
          yield* fromAWoken(body);
          yield* finishTurn;
        }

        const held = yield* fromA("three");
        expect(held).toEqual({
          isError: false,
          text: expect.stringMatching(/^Held: b has used up its Wake budget/),
        });
        yield* fromA("four");
        yield* drain();
        expect(processB.prompts).toHaveLength(3);
        const detail = yield* regent.show(b.id);
        expect(detail).toMatchObject({ inboxCount: 2, heldCount: 2, wakeBudgetLeft: 0 });
        expect(detail.recentMessages.slice(0, 2)).toMatchObject([
          { body: "four", outcome: "held", status: "held" },
          { body: "three", outcome: "held", status: "held" },
        ]);
        const items = (yield* regent.attention()).filter(
          (item) => item.kind === "wake-budget-spent",
        );
        expect(items).toEqual([
          expect.objectContaining({
            thread: "alpha:b",
            summary:
              "alpha:b spent its Wake budget of 2: Messages from other Threads wait in its inbox instead of waking it.",
            hint: "Read them with `regent show alpha:b`. Release them with `regent budget alpha:b --reset`, or by sending alpha:b a Message yourself.",
          }),
        ]);
        expect(yield* notifier.next).toMatchObject({ kind: "wake-budget-spent" });
      }).pipe(Effect.scoped),
  );

  it.effect("with one wake left, Messages waiting go out together and later ones are held", () =>
    Effect.gen(function* () {
      const { regent, b, processB, fromA, finishTurn, drain } = yield* pair;
      yield* fromA("first");
      yield* drain();
      expect(processB.prompts).toHaveLength(2);
      yield* finishTurn;
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 1 });

      yield* processB.startTurn;
      yield* processB.handled;
      expect((yield* regent.show(b.id)).turnState).toBe("working");
      for (const body of ["one", "two", "three"]) {
        expect((yield* fromA(body)).text).toMatch(/^Queued/);
      }
      yield* processB.endTurn("completed");
      yield* processB.handled;
      yield* drain();
      expect(processB.prompts).toHaveLength(3);
      for (const body of ["one", "two", "three"]) expect(processB.prompts[2]).toContain(body);
      yield* finishTurn;
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 0, heldCount: 0 });

      expect((yield* fromA("four")).text).toMatch(/^Held/);
      yield* drain();
      expect(processB.prompts).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("a Message from the user resets it and releases the held Messages, which go free", () =>
    Effect.gen(function* () {
      const { regent, verbs, b, processB, fromA, finishTurn, drain, fromAWoken } = yield* pair;
      for (const body of ["one", "two"]) {
        yield* fromAWoken(body);
        yield* finishTurn;
      }
      yield* fromA("held");

      expect(
        (yield* verbs.human.send({ to: { ref: b.id }, body: "Carry on." })).sent,
      ).toMatchObject({
        outcome: "woke",
      });
      yield* drain();
      expect(processB.prompts).toHaveLength(4);
      expect(processB.prompts[3]).toContain("held");
      expect(processB.prompts[3]).toContain("Carry on.");
      const detail = yield* regent.show(b.id);
      expect(detail).toMatchObject({ wakeBudgetLeft: 2, heldCount: 0 });
      expect(
        (yield* regent.attention(true)).filter((item) => item.kind === "wake-budget-spent"),
      ).toEqual([expect.objectContaining({ resolution: "You sent the Thread a Message." })]);
    }).pipe(Effect.scoped),
  );

  it.effect("`budget --reset` resets it and delivers the held Messages to an idle Thread", () =>
    Effect.gen(function* () {
      const { regent, b, processB, fromA, finishTurn, dispatch, drain, fromAWoken } = yield* pair;
      for (const body of ["one", "two"]) {
        yield* fromAWoken(body);
        yield* finishTurn;
      }
      yield* fromA("held one");
      yield* fromA("held two");

      expect(yield* dispatch("wake.budget.reset", {}, b.id)).toEqual({ left: 2, released: 2 });
      yield* drain();
      expect(processB.prompts).toHaveLength(4);
      expect(processB.prompts[3]).toContain("held one");
      expect(processB.prompts[3]).toContain("held two");
      yield* finishTurn;
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 2, heldCount: 0 });
      // The budget is whole again: the next Message wakes b.
      expect((yield* fromA("after")).text).toMatch(/^Delivered/);
    }).pipe(Effect.scoped),
  );

  // #765: an agent may reset another Thread's budget (ADR-0020); the reset names the agent.
  it.effect("an agent's `budget --reset` names the agent where the user's says you", () =>
    Effect.gen(function* () {
      const { regent, a, b, processA, fromA, finishTurn, dispatch, drain, fromAWoken } =
        yield* pair;
      const spend = Effect.gen(function* () {
        for (const body of ["one", "two"]) {
          yield* fromAWoken(body);
          yield* finishTurn;
        }
        yield* fromA("held");
      });
      const spentItems = regent
        .attention(true)
        .pipe(Effect.map((items) => items.filter((item) => item.kind === "wake-budget-spent")));
      yield* spend;
      const asA = {
        threadId: a.id,
        token: processA.spec.env["REGENT_TOKEN"]!,
        session: processA.sessionRef,
      };
      expect(yield* dispatch("wake.budget.reset", { from: asA }, b.id)).toEqual({
        left: 2,
        released: 1,
      });
      yield* drain();
      yield* finishTurn;
      expect(yield* spentItems).toEqual([
        expect.objectContaining({ resolution: "alpha:a reset the Wake budget." }),
      ]);

      yield* spend;
      yield* dispatch("wake.budget.reset", {}, b.id);
      yield* drain();
      expect((yield* spentItems).map((item) => item.resolution)).toEqual(
        expect.arrayContaining(["alpha:a reset the Wake budget.", "You reset the Wake budget."]),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a reset leaves a stopped Thread's inbox held until the user speaks to it (#117)", () =>
    Effect.gen(function* () {
      const { regent, b, processB, fromA, dispatch, drain } = yield* pair;
      yield* dispatch("thread.stop", {}, b.id);
      const stopped =
        /^Queued: .*the Thread was stopped, so Messages wait until the human next speaks/;
      expect((yield* fromA("one")).text).toMatch(stopped);

      expect(yield* dispatch("wake.budget.reset", {}, b.id)).toEqual({ left: 2, released: 0 });
      yield* drain();
      expect(processB.prompts).toHaveLength(1);
      expect((yield* fromA("two")).text).toMatch(stopped);
      yield* drain();
      expect(processB.prompts).toHaveLength(1);
      expect(yield* regent.show(b.id)).toMatchObject({ inboxCount: 2 });
    }).pipe(Effect.scoped),
  );

  it.effect("a reset leaves what it released for the end of a running turn", () =>
    Effect.gen(function* () {
      const { b, processB, fromA, fromAWoken, finishTurn, dispatch, drain } = yield* pairWith(1);
      yield* fromAWoken("one");
      yield* finishTurn;
      expect((yield* fromA("two")).text).toMatch(/^Held/);
      // pi starts a turn of its own.
      yield* processB.startTurn;
      yield* processB.handled;

      expect(yield* dispatch("wake.budget.reset", {}, b.id)).toMatchObject({ released: 1 });
      yield* drain();
      expect(processB.prompts).toHaveLength(2);

      yield* processB.endTurn("completed");
      yield* processB.handled;
      yield* drain();
      expect(processB.prompts).toHaveLength(3);
      expect(processB.prompts[2]).toMatch(/two$/);
    }).pipe(Effect.scoped),
  );

  it.effect("a reset delivers nothing past a delivery still under way", () =>
    Effect.gen(function* () {
      const { fake, regent, b, processB, linkA, fromA, dispatch, drain } = yield* pair;
      // a's steer into a turn pi started is held before its send, past the turn's end.
      yield* processB.startTurn;
      yield* processB.handled;
      fake.holdNextWrites(1, "before-send");
      expect((yield* linkA.send({ to: "b", body: "steer", mode: "steer" })).text).toMatch(
        /^Steering/,
      );
      yield* fake.writeHeld;
      expect((yield* fromA("queued")).text).toMatch(/^Queued/);
      yield* processB.endTurn("completed");
      yield* processB.handled;
      yield* drain({ held: 1 });
      expect(processB.prompts).toHaveLength(1);

      yield* dispatch("wake.budget.reset", {}, b.id);
      yield* drain({ held: 1 });
      expect((yield* regent.show(b.id)).recentMessages[0]).toMatchObject({
        body: "queued",
        status: "pending",
      });
      // pi takes the steer, and runs it as its next turn; that turn's end delivers what waited.
      yield* fake.releaseWrites;
      yield* drain();
      yield* processB.startTurn;
      yield* processB.endTurn("completed");
      yield* processB.handled;
      yield* drain();
      expect(processB.prompts.at(-1)).toMatch(/queued$/);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a budget raised in the config keeps holding Messages until the user releases them",
    () =>
      Effect.gen(function* () {
        const { regent, b, processB, fromA, finishTurn, configDir, drain, fromAWoken } =
          yield* pair;
        for (const body of ["one", "two"]) {
          yield* fromAWoken(body);
          yield* finishTurn;
        }
        yield* fromA("first");
        NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), "wake_budget = 5\n");
        // A later Message from a must not pass its held earlier one.
        expect((yield* fromA("second")).text).toMatch(/^Held/);
        yield* drain();
        expect(processB.prompts).toHaveLength(3);
        expect(yield* regent.show(b.id)).toMatchObject({ heldCount: 2, wakeBudgetLeft: 3 });
      }).pipe(Effect.scoped),
  );

  it.effect("an interrupt spends one wake for the prompt it starts, with what waited", () =>
    Effect.gen(function* () {
      const { regent, b, processB, processA, linkOf, drain } = yield* pair;
      yield* processB.startTurn;
      yield* processB.handled;
      expect((yield* regent.show(b.id)).turnState).toBe("working");
      const linkA = yield* linkOf(processA);
      expect((yield* linkA.send({ to: "b", body: "queued" })).text).toMatch(/^Queued/);
      yield* linkA.send({ to: "b", body: "stop", mode: "interrupt" });
      yield* drain();
      expect(processB.interrupts).toBe(1);
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 2 });
      yield* processB.endTurn("interrupted");
      yield* processB.handled;
      yield* drain();
      expect(processB.prompts).toHaveLength(2);
      expect(processB.prompts[1]).toContain("queued");
      expect(processB.prompts[1]).toContain("stop");
      expect(yield* regent.show(b.id)).toMatchObject({ wakeBudgetLeft: 1 });
    }).pipe(Effect.scoped),
  );

  it.effect("a steer read into the running turn does not spend it", () =>
    Effect.gen(function* () {
      const { regent, b, processB, processA, linkOf, drain } = yield* pair;
      yield* processB.startTurn;
      yield* processB.handled;
      expect((yield* regent.show(b.id)).turnState).toBe("working");
      const linkA = yield* linkOf(processA);
      expect((yield* linkA.send({ to: "b", body: "steer", mode: "steer" })).text).toMatch(
        /^Steering/,
      );
      yield* drain();
      expect(processB.steers).toHaveLength(1);
      yield* processB.readSteer(processB.steers[0]!.ref);
      yield* processB.handled;
      const detail = yield* regent.show(b.id);
      expect(detail.recentMessages.some((m) => m.outcome === "steered")).toBe(true);
      expect(detail).toMatchObject({ wakeBudgetLeft: 2 });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a handled late steer spends the last wake, so the next unsolicited Message waits",
    () =>
      Effect.gen(function* () {
        // The user's steer is read at once and its reply held, so a's steer waits behind it.
        const { regent, verbs, b, processB, linkA, drain } = yield* pairWith(1, {
          echoSteersEarly: true,
        });
        yield* processB.startTurn;
        yield* processB.handled;
        expect((yield* regent.show(b.id)).turnState).toBe("working");
        yield* verbs.human.send({ to: { ref: b.id }, body: "The user's steer.", mode: "steer" });
        yield* processB.steered(1);
        expect((yield* linkA.send({ to: "b", body: "late", mode: "steer" })).text).toMatch(
          /^Steering/,
        );
        // The turn ends before a's steer goes out, so it goes as a prompt, which pi handles.
        yield* processB.endTurn("completed");
        yield* processB.handled;
        expect((yield* linkA.send({ to: "b", body: "next" })).text).toMatch(/^Queued/);
        processB.handlesPrompts = true;
        yield* processB.releaseSteer;
        yield* processB.handled;
        yield* drain();
        expect(processB.prompts.at(-1)?.endsWith("late")).toBe(true);
        expect(processB.prompts.some((prompt) => prompt.includes("next"))).toBe(false);
        const detail = yield* regent.show(b.id);
        expect(detail).toMatchObject({ wakeBudgetLeft: 0, heldCount: 1 });
        expect(detail.recentMessages[0]).toMatchObject({ body: "next", status: "held" });
      }).pipe(Effect.scoped),
  );
});

describe("allot", () => {
  const message = (id: string, sender: string, paid = 0) => ({
    message_id: id,
    sender,
    budget_spent: paid,
  });

  it("delivers Messages together for one wake, marking each unsolicited one paid", () => {
    expect(
      allot(
        [
          message("1", "t1"),
          message("2", "human"),
          message("3", "t2", 1),
          message("4", "t1"),
          message("5", "t2"),
        ],
        1,
      ),
    ).toEqual({ deliver: ["1", "2", "3", "4", "5"], spend: ["1", "4", "5"], hold: [] });
  });

  it("spends nothing on human's and already-paid Messages delivered together", () => {
    expect(allot([message("1", "human"), message("2", "t1", 1)], 0)).toEqual({
      deliver: ["1", "2"],
      spend: [],
      hold: [],
    });
  });

  it("holds every unsolicited Message once the budget is spent, and delivers the rest", () => {
    expect(
      allot(
        [message("1", "t1"), message("2", "human"), message("3", "t2", 1), message("4", "t1")],
        0,
      ),
    ).toEqual({ deliver: ["2", "3"], spend: [], hold: ["1", "4"] });
  });
});
