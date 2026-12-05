/**
 * Waits (#710, #713): `regent_wait` starts a command for the calling Thread and returns at once,
 * and the command's end wakes the Thread with a Message that spends no Wake budget. Driven over
 * the daemon socket with fake pi drivers and the fake wait runner (`fakeWaitRunner.ts`), as
 * `hooks.test.ts` drives hooks. `waits.process.test.ts` runs real commands.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds the wait's paths under the state directory.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { agentTools } from "../src/adapters/AgentLink.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import type { WaitRunner } from "../src/waits/WaitRunner.ts";
import { field, piTurn, setupDelegate } from "./delegateFixture.ts";
import { makeFakeWaitRunner } from "./fakeWaitRunner.ts";
import { tempStateDir } from "./harness.ts";

describe("the regent_wait tool", () => {
  it("is in the one agent tool catalog every harness registers, with the same inputs", () => {
    const waitTools = [CLAUDE_HARNESS, CODEX_HARNESS, PI_HARNESS].map((harness) =>
      agentTools(harness.subagentTool).find((tool) => tool.name === "regent_wait"),
    );
    for (const tool of waitTools) {
      expect(tool).toBeDefined();
      expect(tool!.inputSchema).toEqual(waitTools[0]!.inputSchema);
      expect(tool!.description).toBe(waitTools[0]!.description);
    }
    expect(waitTools[0]!.inputSchema).toMatchObject({
      properties: { command: { type: "array", items: { type: "string" } } },
      required: ["command"],
    });
  });
});

/** Thread `a` in a turn, with its link: the agent that starts waits. */
const agentInTurn = (config?: string) =>
  Effect.gen(function* () {
    const fixture = yield* setupDelegate(config === undefined ? {} : { config });
    const { world } = fixture;
    const a = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
    const process = yield* world.wake(world.pi, a.id);
    yield* process.startTurn;
    yield* process.handled;
    const link = yield* world.linkOf(process);
    return { fixture, world, a, process, link };
  });

describe("a wait", () => {
  it.effect("returns a wait id at once, and starts the command in the Thread's workspace", () =>
    Effect.gen(function* () {
      const { world, a, link } = yield* agentInTurn();
      const started = yield* link.wait({ command: ["gh", "pr", "checks", "12", "--watch"] });

      expect(started.isError).toBe(false);
      const waitId = field(started.text, "wait_id")!;
      expect(waitId).toMatch(/^wait-/);
      expect(field(started.text, "next")).toContain("a Message wakes you when the command ends");
      yield* world.drain();
      expect(world.waits.runs).toEqual([
        expect.objectContaining({
          waitId,
          argv: ["gh", "pr", "checks", "12", "--watch"],
          cwd: (yield* world.regent.show(a.id)).cwd,
          dir: NodePath.join(world.stateDir, "waits", waitId),
        }),
      ]);
      // The command's credentials are no Thread's.
      expect(world.waits.runs[0]!.env["REGENT_TOKEN"]).toBeUndefined();
      expect(field(started.text, "log")).toBe(
        NodePath.join(world.stateDir, "waits", waitId, "output.log"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a command that is not an argv array", () =>
    Effect.gen(function* () {
      const { world, link } = yield* agentInTurn();
      for (const command of [[], "gh pr checks 12", [1, 2], [""]]) {
        const refused = yield* link.wait({ command });
        expect(refused.isError, JSON.stringify(command)).toBe(true);
        expect(refused.text).toContain("regent_wait needs `command`");
      }
      yield* world.drain();
      expect(world.waits.runs).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "wakes its Thread when the command ends, with how it ended, and spends no Wake budget",
    () =>
      Effect.gen(function* () {
        const { world, a, process, link } = yield* agentInTurn("wake_budget = 1\n");
        const started = yield* link.wait({ command: ["sh", "-c", "make it's done"] });
        const waitId = field(started.text, "wait_id")!;
        yield* process.endTurn("completed", "Waiting on the build.");
        yield* process.handled;
        yield* world.drain();
        // Another Thread spends a's one wake.
        const b = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "b" }))
          .thread;
        const linkB = yield* world.linkOf(yield* world.wake(world.pi, b.id));
        yield* linkB.send({ to: "a", body: "A side question." });
        yield* world.drain();
        expect(process.prompts.at(-1)).toContain("A side question.");
        yield* piTurn(process, "Answered.");
        yield* world.drain();
        expect((yield* world.regent.show(a.id)).wakeBudgetLeft).toBe(0);

        yield* TestClock.adjust(Duration.seconds(252));
        yield* world.waits.end(waitId, { code: 2, tail: "compiling\nerror: it failed" });
        yield* world.drain();

        // Its idle process stopped meanwhile, so a new one takes the wake.
        const woken = world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
        expect(woken.prompts.at(-1)).toBe(
          [
            `[regent: Your wait ${waitId} ended. \`sh -c 'make it'\\''s done'\` exited with code 2 after 4m 12s.]`,
            "The end of its output:\ncompiling\nerror: it failed",
            `Its full output is in ${NodePath.join(world.stateDir, "waits", waitId, "output.log")}.`,
          ].join("\n\n"),
        );
        const shown = yield* world.regent.show(a.id);
        expect(shown.wakeBudgetLeft).toBe(0);
        expect(shown.heldCount).toBe(0);
        expect(shown.recentMessages[0]).toMatchObject({ outcome: "woke" });
      }).pipe(Effect.scoped),
  );

  it.effect("that ends mid-turn waits for the turn's end, then is delivered", () =>
    Effect.gen(function* () {
      const { world, process, link } = yield* agentInTurn();
      const waitId = field((yield* link.wait({ command: ["true"] })).text, "wait_id")!;
      yield* world.drain();
      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain();
      expect(process.prompts).toHaveLength(1);

      yield* process.endTurn("completed", "Done for now.");
      yield* process.handled;
      yield* world.drain();
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toContain(
        `Your wait ${waitId} ended. \`true\` exited with code 0`,
      );
      expect(process.prompts[1]).toContain("It wrote no output.");
    }).pipe(Effect.scoped),
  );
});

/** A daemon on `dirs` with `runner`, whose `stop` closes it as a restart does. */
const daemonOn = (dirs: { readonly root: string; readonly stateDir: string }, runner: WaitRunner) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const fixture = yield* setupDelegate({ ...dirs, waitRunner: runner }).pipe(
      Scope.provide(scope),
    );
    return { ...fixture, stop: Scope.close(scope, Exit.void) };
  });

describe("a wait across a daemon restart", () => {
  it.effect("is watched again, and its end wakes its Thread, without starting it again", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const fake = makeFakeWaitRunner();
      const first = yield* daemonOn(dirs, fake.runner);
      const a = (yield* first.world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* first.world.wake(first.world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* first.world.linkOf(process);
      const waitId = field(
        (yield* link.wait({ command: ["gh", "run", "watch"] })).text,
        "wait_id",
      )!;
      yield* process.endTurn("completed", "Waiting on CI.");
      yield* process.handled;
      yield* first.world.drain();
      yield* first.stop;

      const next = yield* daemonOn(dirs, fake.runner);
      yield* next.world.drain();
      yield* fake.end(waitId, { code: 0, tail: "all green" });
      yield* next.world.drain();

      expect(fake.runs).toHaveLength(1);
      const woken = next.world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      expect(woken.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`gh run watch\` exited with code 0`,
      );
      expect(woken.prompts.at(-1)).toContain("all green");
    }).pipe(Effect.scoped),
  );

  it.effect("whose spawn is replayed finds the command's pid, and never starts it twice", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const fake = makeFakeWaitRunner();
      // The daemon stops after the command starts and before it records the pid.
      const stopsMidSpawn: WaitRunner = {
        ...fake.runner,
        start: (spawn) => fake.runner.start(spawn).pipe(Effect.andThen(Effect.never)),
      };
      const first = yield* daemonOn(dirs, stopsMidSpawn);
      const a = (yield* first.world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* first.world.wake(first.world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* first.world.linkOf(process);
      const waitId = field((yield* link.wait({ command: ["make"] })).text, "wait_id")!;
      yield* fake.next;
      yield* first.stop;

      const next = yield* daemonOn(dirs, fake.runner);
      yield* next.world.drain();
      yield* fake.end(waitId, { code: 0 });
      yield* next.world.drain();

      expect(fake.runs).toHaveLength(1);
      // The restart cut a's turn off; the wait's end goes after the turn that continues it.
      const resumed = next.world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      yield* piTurn(resumed, "Carried on.");
      yield* next.world.drain();
      expect(resumed.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`make\` exited with code 0`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("that never recorded a process ends as lost, and wakes its Thread", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const fake = makeFakeWaitRunner();
      // Every spawn fails until the outbox gives it up.
      const broken: WaitRunner = { ...fake.runner, start: () => Effect.die("no fork") };
      const first = yield* daemonOn(dirs, broken);
      const a = (yield* first.world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* first.world.wake(first.world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* first.world.linkOf(process);
      const waitId = field((yield* link.wait({ command: ["make"] })).text, "wait_id")!;
      yield* process.endTurn("completed", "Waiting on the build.");
      yield* process.handled;
      yield* first.world.drain({ advance: true });
      yield* first.stop;

      const next = yield* daemonOn(dirs, fake.runner);
      yield* next.world.drain();

      expect(fake.runs).toEqual([]);
      const woken = next.world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      expect(woken.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`make\` was lost: Regent lost it before it recorded its process.`,
      );
    }).pipe(Effect.scoped),
  );
});
