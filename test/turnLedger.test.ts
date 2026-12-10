/**
 * The Turn ledger's shared rules (#96, story 20 of #93), each tested once through the socket,
 * driven by whichever source states it most plainly. Every source is a translator into the same
 * ledger (`src/headless/TurnLedger.ts`), so a rule tested here holds for all four; each source's
 * own test file checks only what its reports translate to.
 *
 * Two rules are tested where their module is: the implicit Reply (`replyDelivery.test.ts`), and
 * approval expiry at a turn's end (`approvals.test.ts` for Claude, `codexThreads.test.ts` for a
 * harness that settles its own).
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { FakeProcess } from "./fakeDriver.ts";
import { runHookScript } from "./hookScript.ts";
import { makeWorld } from "./world.ts";
import { createdThread } from "./createFixture.ts";

const TEST_PATH = process.env["PATH"] ?? "";

const boot = (harness: "pi" | "claude", config?: string) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "${harness}"\nmodel = "model-1"\n` },
      ...(config === undefined ? {} : { config }),
    });
    const thread = createdThread(
      yield* world.dispatch("thread.create", {
        cwd: world.dir("alpha"),
      }),
    ) as { id: string };
    const show = () => world.regent.show(thread.id);
    const turns = () =>
      show().pipe(
        Effect.map((detail) =>
          // `any`: the wire is untyped until the command catalogue (#99).
          detail.recentTurns.map((turn: any) => [turn.origin, turn.status]).reverse(),
        ),
      );
    return { world, thread, show, turns, fake: world[harness] };
  });

/** Claude's hooks for one launch, run through the adapter plugin's real hook script. */
const hooksOf = (process: FakeProcess) => {
  const fire = (event: string, input: Record<string, unknown>) =>
    runHookScript(
      event,
      JSON.stringify({ session_id: process.sessionRef, hook_event_name: event, ...input }),
      { PATH: TEST_PATH, ...process.spec.env },
    );
  return {
    prompt: (promptId: string, prompt: string) =>
      fire("UserPromptSubmit", { prompt_id: promptId, prompt }),
  };
};

describe("the Turn ledger", () => {
  it.effect("cuts the open turn when another starts before it ends", () =>
    Effect.gen(function* () {
      const { world, thread, turns, fake } = yield* boot("claude");
      const process = yield* world.wake(fake, thread.id, "Say hello.");
      const hooks = hooksOf(process);
      yield* hooks.prompt("p1", "Say hello.");
      yield* hooks.prompt("p2", "<task-notification>done</task-notification>");

      expect(yield* turns()).toEqual([
        ["regent", "interrupted"],
        ["harness", "open"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("records who started each turn: a delivery, the harness, or the user", () =>
    Effect.gen(function* () {
      const { world, thread, turns, fake } = yield* boot("pi");
      const process = yield* world.wake(fake, thread.id, "Say hello.");
      yield* process.startTurn;
      yield* process.endTurn("completed", "Hello.");
      yield* process.startTurn;
      yield* process.endTurn("completed", "A background task finished.");
      yield* process.startTurnByHuman;
      yield* process.endTurn("completed", "Hi, the user.");
      yield* process.handled;

      expect(yield* turns()).toEqual([
        ["regent", "completed"],
        ["harness", "completed"],
        ["human", "completed"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "holds the inbox after the user's stop, and delivers what waited once they speak and the turn ends",
    () =>
      Effect.gen(function* () {
        const { world, thread, show, fake } = yield* boot("pi");
        const process = yield* world.wake(fake, thread.id, "Say hello.");
        yield* process.startTurn;
        expect(
          (yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Next." })).sent,
        ).toMatchObject({ outcome: "queued" });

        yield* process.endTurnByHuman;
        yield* process.handled;
        const stopped = yield* show();
        expect(stopped.recentTurns[0]).toMatchObject({ origin: "regent", status: "interrupted" });
        expect(stopped.inboxCount).toBe(1);
        expect(process.prompts).toEqual(["Say hello."]);

        // The user typing is the user speaking: the hold lifts, and the turn's end delivers what waited.
        yield* process.startTurnByHuman;
        yield* process.endTurn("completed", "Done.");
        yield* process.handled;
        yield* world.drain();
        expect(process.prompts).toHaveLength(2);
        expect(process.prompts[1]).toBe("Next.");
      }).pipe(Effect.scoped),
  );

  it.effect("spends a wake on a continuation's turn", () =>
    Effect.gen(function* () {
      const { world, thread, show, fake } = yield* boot("pi", "wake_budget = 2\n");
      const first = yield* world.wake(fake, thread.id, "Say hello.");
      yield* first.startTurn;
      expect(yield* show()).toMatchObject({ wakeBudgetLeft: 2 });

      // The process died mid-turn: regent continues the turn in a new one (story 38).
      yield* first.exit(1);
      yield* first.released;
      yield* world.drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;
      yield* world.drain();
      const detail = yield* show();
      expect(detail.recentTurns[0]?.origin).toBe("continuation");
      expect(detail).toMatchObject({ turnState: "working", wakeBudgetLeft: 1 });
    }).pipe(Effect.scoped),
  );
});
