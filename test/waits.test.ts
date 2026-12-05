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
import * as TestClock from "effect/testing/TestClock";
import { agentTools } from "../src/adapters/AgentLink.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { field, piTurn, setupDelegate } from "./delegateFixture.ts";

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

describe("a wait's timeout (#715)", () => {
  /** The prompt that last woke Thread `a`, in whichever process took the wake. */
  const lastPrompt = (
    world: {
      readonly pi: {
        readonly processes: ReadonlyArray<{
          readonly spec: { readonly threadId: string };
          readonly prompts: ReadonlyArray<string>;
        }>;
      };
    },
    threadId: string,
  ) => world.pi.processes.findLast((p) => p.spec.threadId === threadId)!.prompts.at(-1);

  it.effect(
    "kills the command's process group after 2 hours, and wakes the Thread with how it ended",
    () =>
      Effect.gen(function* () {
        const { world, a, process, link } = yield* agentInTurn();
        const started = yield* link.wait({ command: ["gh", "pr", "checks", "12", "--watch"] });
        const waitId = field(started.text, "wait_id")!;
        yield* process.endTurn("completed", "Waiting on CI.");
        yield* process.handled;
        yield* world.drain();
        const { pid } = world.waits.runs[0]!;

        yield* TestClock.adjust(Duration.minutes(119));
        yield* world.drain();
        expect(world.waits.kills).toEqual([]);

        world.waits.output(waitId, "pending checks: 3\nstill waiting");
        yield* world.drain({ advance: true });
        // Only the group of the pid its start captured.
        expect(world.waits.kills).toEqual([
          { waitId, pid, dir: NodePath.join(world.stateDir, "waits", waitId) },
        ]);
        // The watch heard the command die, but the end is the timeout's.
        expect(lastPrompt(world, a.id)).toBe(
          [
            `[regent: Your wait ${waitId} ended. \`gh pr checks 12 --watch\` timed out after 2h 0m, so Regent killed its process group.]`,
            "The end of its output:\npending checks: 3\nstill waiting",
            `Its full output is in ${field(started.text, "log")}.`,
          ].join("\n\n"),
        );
        expect((yield* world.regent.show(a.id)).recentMessages[0]).toMatchObject({
          id: `wait:${waitId}`,
          outcome: "woke",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("takes its length from the tool's timeout input", () =>
    Effect.gen(function* () {
      const { world, a, process, link } = yield* agentInTurn();
      const waitId = field(
        (yield* link.wait({ command: ["make"], timeout: "1h30m" })).text,
        "wait_id",
      )!;
      yield* process.endTurn("completed", "Building.");
      yield* process.handled;
      yield* world.drain();

      yield* TestClock.adjust(Duration.minutes(89));
      yield* world.drain();
      expect(world.waits.kills).toEqual([]);
      yield* world.drain({ advance: true });
      expect(world.waits.kills.map((kill) => kill.waitId)).toEqual([waitId]);
      expect(lastPrompt(world, a.id)).toContain(
        "`make` timed out after 1h 30m, so Regent killed its process group",
      );
      expect(lastPrompt(world, a.id)).toContain("It wrote no output.");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a timeout that is not a duration, and starts nothing", () =>
    Effect.gen(function* () {
      const { world, link } = yield* agentInTurn();
      for (const timeout of ["soon", "0s", "2 hours", "-1h", 30, ""]) {
        const refused = yield* link.wait({ command: ["true"], timeout });
        expect(refused.isError, JSON.stringify(timeout)).toBe(true);
        expect(refused.text).toContain("timeout must be a duration such as 30s, 10m, 2h or 1h30m");
      }
      yield* world.drain();
      expect(world.waits.runs).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("kills nothing for a wait whose command already ended", () =>
    Effect.gen(function* () {
      const { world, a, process, link } = yield* agentInTurn();
      const waitId = field(
        (yield* link.wait({ command: ["true"], timeout: "5m" })).text,
        "wait_id",
      )!;
      yield* process.endTurn("completed", "Waiting.");
      yield* process.handled;
      yield* world.drain();
      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain({ advance: true });

      expect(world.waits.kills).toEqual([]);
      expect(lastPrompt(world, a.id)).toContain("`true` exited with code 0");
      const fromWait = (yield* world.regent.show(a.id)).recentMessages.filter(
        (message) => message.id === `wait:${waitId}`,
      );
      expect(fromWait).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
