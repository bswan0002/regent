/**
 * Waits (#710, #713): `regent_wait` starts a command for the calling Thread and returns at once,
 * and the command's end wakes the Thread with a Message that spends no Wake budget. Driven over
 * the daemon socket with fake pi drivers and the fake wait runner (`fakeWaitRunner.ts`), as
 * `hooks.test.ts` drives hooks. `waits.process.test.ts` runs real commands.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds the wait's paths under the state directory.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { MAX_EFFECT_ATTEMPTS } from "../src/engine/Worker.ts";
import { agentTools } from "../src/adapters/AgentLink.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { OPENCODE_HARNESS } from "../src/opencode/harness.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { WaitCancel } from "../src/waits/operations.ts";
import type { WaitRunner } from "../src/waits/WaitRunner.ts";
import { field, piTurn, setupCreate, single } from "./createFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { makeFakeWaitRunner } from "./fakeWaitRunner.ts";
import { tempStateDir } from "./harness.ts";

describe("the regent_wait tool", () => {
  it("is in the one agent tool catalog every harness registers, with the same inputs", () => {
    const waitTools = [CLAUDE_HARNESS, CODEX_HARNESS, PI_HARNESS, OPENCODE_HARNESS].map((harness) =>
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
    const fixture = yield* setupCreate(config === undefined ? {} : { config });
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
        const woken = yield* world.processOf(world.pi, a.id);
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

/** The user creates a Thread with a task, and the child serving it starts a turn, with its link. */
const responderInTurn = (config?: string) =>
  Effect.gen(function* () {
    const fixture = yield* setupCreate(config === undefined ? {} : { config });
    const { world } = fixture;
    const spawned = single(
      yield* world.verbs.human.create({ where: { project: "alpha" }, task: "Land the PR." }),
    );
    const process = yield* world.processOf(world.pi, spawned.thread.id);
    yield* process.startTurn;
    yield* process.handled;
    const link = yield* world.linkOf(process);
    return { fixture, world, thread: spawned.thread, requestId: spawned.requestId!, link };
  });

/** Starts a wait from the Thread's running turn, and returns its id. */
const startWait = (link: Effect.Success<ReturnType<typeof responderInTurn>>["link"]) =>
  link
    .wait({ command: ["gh", "pr", "checks", "12", "--watch"] })
    .pipe(Effect.map((started) => field(started.text, "wait_id")!));

describe("a pending wait holds its Thread's Reply", () => {
  it.effect(
    "a turn that ends mid-wait sends no Reply, and the turn after the wait's end replies",
    () =>
      Effect.gen(function* () {
        const { fixture, world, thread, requestId, link } = yield* responderInTurn();
        const waitId = yield* startWait(link);
        const first = yield* world.processOf(world.pi, thread.id);
        yield* first.endTurn("completed", "Pushed, waiting on CI.");
        yield* first.handled;
        yield* world.drain();
        expect((yield* fixture.regent.request(requestId)).state).toBe("open");
        expect((yield* fixture.regent.show(thread.id)).turnState).toBe("waiting");

        yield* world.waits.end(waitId, { code: 0, tail: "all checks passed" });
        yield* world.drain();
        const woken = yield* world.processOf(world.pi, thread.id);
        expect(woken.prompts.at(-1)).toContain(`Your wait ${waitId} ended.`);
        expect((yield* fixture.regent.show(thread.id)).turnState).toBe("working");
        yield* piTurn(woken, "Merged abc123.");
        yield* world.drain();
        expect(yield* fixture.regent.request(requestId)).toMatchObject({
          state: "replied",
          outcome: "Merged abc123.",
        });
        expect((yield* fixture.regent.show(thread.id)).turnState).toBe("idle");
      }).pipe(Effect.scoped),
  );

  it.effect("a Message mid-wait wakes the Thread, and the turn it starts ends with no Reply", () =>
    Effect.gen(function* () {
      const { fixture, world, thread, requestId, link } = yield* responderInTurn();
      const waitId = yield* startWait(link);
      const first = yield* world.processOf(world.pi, thread.id);
      yield* first.endTurn("completed", "Waiting on CI.");
      yield* first.handled;
      yield* world.drain();

      yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Rebase on main first." });
      yield* world.drain();
      const woken = yield* world.processOf(world.pi, thread.id);
      expect(woken.prompts.at(-1)).toContain("Rebase on main first.");
      yield* piTurn(woken, "Rebased; still waiting on CI.");
      yield* world.drain();
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");
      expect((yield* fixture.regent.show(thread.id)).turnState).toBe("waiting");

      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain();
      yield* piTurn(yield* world.processOf(world.pi, thread.id), "Merged.");
      yield* world.drain();
      expect(yield* fixture.regent.request(requestId)).toMatchObject({
        state: "replied",
        outcome: "Merged.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "with several waits pending, the Reply waits for the last, and each returns its own Message",
    () =>
      Effect.gen(function* () {
        const { fixture, world, thread, requestId, link } = yield* responderInTurn();
        const one = yield* startWait(link);
        const two = yield* startWait(link);
        const first = yield* world.processOf(world.pi, thread.id);
        yield* first.endTurn("completed", "Waiting on both.");
        yield* first.handled;
        yield* world.drain();

        yield* world.waits.end(one, { code: 0 });
        yield* world.drain();
        const afterOne = yield* world.processOf(world.pi, thread.id);
        expect(afterOne.prompts.at(-1)).toContain(`Your wait ${one} ended.`);
        expect(afterOne.prompts.at(-1)).not.toContain(two);
        yield* piTurn(afterOne, "One down.");
        yield* world.drain();
        expect((yield* fixture.regent.request(requestId)).state).toBe("open");
        expect((yield* fixture.regent.show(thread.id)).turnState).toBe("waiting");

        yield* world.waits.end(two, { code: 1 });
        yield* world.drain();
        const afterTwo = yield* world.processOf(world.pi, thread.id);
        expect(afterTwo.prompts.at(-1)).toContain(`Your wait ${two} ended.`);
        yield* piTurn(afterTwo, "Both done.");
        yield* world.drain();
        expect(yield* fixture.regent.request(requestId)).toMatchObject({
          state: "replied",
          outcome: "Both done.",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("a wait that ends mid-turn holds the Reply until a turn has read how it ended", () =>
    Effect.gen(function* () {
      const { fixture, world, thread, requestId, link } = yield* responderInTurn();
      const waitId = yield* startWait(link);
      yield* world.drain();
      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain();
      const first = yield* world.processOf(world.pi, thread.id);
      yield* first.endTurn("completed", "Pushed, waiting on CI.");
      yield* first.handled;
      yield* world.drain();
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");

      const woken = yield* world.processOf(world.pi, thread.id);
      expect(woken.prompts.at(-1)).toContain(`Your wait ${waitId} ended.`);
      yield* piTurn(woken, "Merged.");
      yield* world.drain();
      expect(yield* fixture.regent.request(requestId)).toMatchObject({
        state: "replied",
        outcome: "Merged.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("raises no request-stalled item while its responder waits", () =>
    Effect.gen(function* () {
      const { fixture, world, thread, requestId, link } = yield* responderInTurn(
        "request_attention_after_seconds = 600\n",
      );
      const waitId = yield* startWait(link);
      // Cut off, so no Reply ends the Request: only the wait keeps it from stalling.
      const first = yield* world.processOf(world.pi, thread.id);
      yield* first.endTurn("interrupted", "Waiting on CI.");
      yield* first.handled;
      yield* world.drain({ advance: true });
      const stalled = (yield* world.regent.attention(true)).filter(
        (item) => item.kind === "request-stalled",
      );
      expect(stalled).toEqual([]);
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");
      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain();
    }).pipe(Effect.scoped),
  );

  it.effect("a Thread that fails its own Request keeps its wait, which still wakes it", () =>
    Effect.gen(function* () {
      const { fixture, world, thread, requestId, link } = yield* responderInTurn();
      const waitId = yield* startWait(link);
      const failed = yield* link.fail({ reason: "CI is red on main." });
      expect(failed.isError).toBe(false);
      const first = yield* world.processOf(world.pi, thread.id);
      yield* first.endTurn("completed", "Gave up.");
      yield* first.handled;
      yield* world.drain();
      expect((yield* fixture.regent.request(requestId)).state).toBe("failed");
      expect((yield* fixture.regent.show(thread.id)).turnState).toBe("waiting");

      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain();
      expect((yield* world.processOf(world.pi, thread.id)).prompts.at(-1)).toContain(
        `Your wait ${waitId} ended.`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a Thread that answers a question keeps its wait, which still wakes it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { world } = fixture;
      const lead = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const leadProcess = yield* world.wake(world.pi, lead.id);
      const leadLink = yield* world.linkOf(leadProcess);
      yield* leadProcess.startTurn;
      yield* leadLink.create({ task: "Fix the login bug.", name: "child" });
      const waitId = field((yield* leadLink.wait({ command: ["true"] })).text, "wait_id")!;
      yield* leadProcess.endTurn("completed", "Spawned, and waiting.");
      yield* leadProcess.handled;
      const child = yield* fixture.regent.show("child");
      const childProcess = yield* world.processOf(world.pi, child.id);
      const childLink = yield* world.linkOf(childProcess);
      yield* childProcess.startTurn;
      const asked = field((yield* childLink.ask({ question: "OAuth?" })).text, "question_id")!;
      yield* childProcess.endTurn("completed", "I asked.");
      yield* childProcess.handled;
      yield* world.drain();

      const woken = yield* world.processOf(world.pi, lead.id);
      yield* woken.startTurn;
      const answered = yield* leadLink.answer({ question_id: asked, answer: "Yes." });
      expect(answered.isError).toBe(false);
      yield* woken.endTurn("completed", "Answered.");
      yield* woken.handled;
      yield* world.drain();
      expect((yield* fixture.regent.request(asked)).state).toBe("replied");

      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain();
      expect((yield* world.processOf(world.pi, lead.id)).prompts.at(-1)).toContain(
        `Your wait ${waitId} ended.`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a Thread that serves no Request shows waiting while its wait runs", () =>
    Effect.gen(function* () {
      const { world, a, process, link } = yield* agentInTurn();
      const waitId = field((yield* link.wait({ command: ["true"] })).text, "wait_id")!;
      yield* process.endTurn("completed", "Waiting.");
      yield* process.handled;
      yield* world.drain();
      expect((yield* world.regent.show(a.id)).turnState).toBe("waiting");
      yield* world.waits.end(waitId, { code: 0 });
      yield* world.drain();
      yield* piTurn(yield* world.processOf(world.pi, a.id), "Done.");
      yield* world.drain();
      expect((yield* world.regent.show(a.id)).turnState).toBe("idle");
    }).pipe(Effect.scoped),
  );
});

/** A daemon on `dirs` with `runner`, whose `stop` closes it as a restart does. */
const daemonOn = (dirs: { readonly root: string; readonly stateDir: string }, runner: WaitRunner) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const fixture = yield* setupCreate({ ...dirs, waitRunner: runner }).pipe(Scope.provide(scope));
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

  it.effect("still times out, by the timer the first daemon set (#717, #715)", () =>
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
        (yield* link.wait({ command: ["gh", "run", "watch"], timeout: "10m" })).text,
        "wait_id",
      )!;
      yield* process.endTurn("completed", "Waiting on CI.");
      yield* process.handled;
      yield* first.world.drain();
      yield* first.stop;

      const next = yield* daemonOn(dirs, fake.runner);
      yield* next.world.drain({ advance: true });

      expect(fake.kills.map((kill) => [kill.waitId, kill.pid])).toEqual([
        [waitId, fake.runs[0]!.pid],
      ]);
      const woken = next.world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      expect(woken.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`gh run watch\` timed out after 10m 0s`,
      );
    }).pipe(Effect.scoped),
  );

  /**
   * Thread `a` on a first daemon starts a wait, then ends it by `end`, and the daemon stops after
   * its kill signals the command and before it records the end (#731).
   */
  const stopMidKill = <E>(
    end: (started: {
      readonly link: Effect.Success<
        ReturnType<Effect.Success<ReturnType<typeof daemonOn>>["world"]["linkOf"]>
      >;
      readonly waitId: string;
    }) => Effect.Effect<unknown, E>,
    timeout?: string,
  ) =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const fake = makeFakeWaitRunner();
      const signalled = yield* Deferred.make<void>();
      // The kill signals the group, then the daemon stops before it can record the end.
      const stopsMidKill: WaitRunner = {
        ...fake.runner,
        kill: (wait) =>
          fake.runner
            .kill(wait)
            .pipe(
              Effect.andThen(Deferred.succeed(signalled, undefined)),
              Effect.andThen(Effect.never),
            ),
      };
      const first = yield* daemonOn(dirs, stopsMidKill);
      const a = (yield* first.world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* first.world.wake(first.world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* first.world.linkOf(process);
      const waitId = field(
        (yield* link.wait({
          command: ["gh", "run", "watch"],
          ...(timeout === undefined ? {} : { timeout }),
        })).text,
        "wait_id",
      )!;
      yield* process.endTurn("completed", "Waiting on CI.");
      yield* process.handled;
      yield* first.world.drain();
      yield* end({ link, waitId });
      // Drains until the kill signals: moving the clock alone does not wake a worker slot still
      // reading the outbox (#858).
      yield* Effect.raceFirst(Deferred.await(signalled), first.world.drain());
      yield* first.stop;

      const next = yield* daemonOn(dirs, fake.runner);
      yield* next.world.drain();
      return { fake, next, a, waitId };
    });

  it.effect("mid-cancel ends as cancelled, and is killed again to be sure (#731)", () =>
    Effect.gen(function* () {
      const { fake, next, a, waitId } = yield* stopMidKill(({ link, waitId }) =>
        link.cancel({ request_id: waitId }).pipe(Effect.asVoid),
      );
      // The restarted watch found the command gone, but the end is the cancel's.
      expect(fake.kills.map((kill) => kill.waitId)).toEqual([waitId, waitId]);
      const woken = next.world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      expect(woken.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`gh run watch\` was cancelled after 0s (you cancelled it), so Regent killed its process group.`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("mid-timeout ends as timed out, and is killed again to be sure (#731)", () =>
    Effect.gen(function* () {
      const { fake, next, a, waitId } = yield* stopMidKill(
        () => TestClock.adjust(Duration.minutes(10)),
        "10m",
      );
      expect(fake.kills.map((kill) => kill.waitId)).toEqual([waitId, waitId]);
      const woken = next.world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      expect(woken.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`gh run watch\` timed out after 10m 0s`,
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
      // Through the spawn's retries until the outbox gives it up, well before the wait's timeout.
      for (let attempt = 0; attempt < MAX_EFFECT_ATTEMPTS; attempt++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* first.world.drain();
      }
      yield* first.stop;

      const next = yield* daemonOn(dirs, fake.runner);
      yield* next.world.drain();

      expect(fake.runs).toEqual([]);
      const woken = next.world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      expect(woken.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`make\` was lost after 5m 0s. Regent lost it before it recorded its process.`,
      );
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

  it.effect("releases the Reply it held, once the Thread has read that it timed out", () =>
    Effect.gen(function* () {
      const { fixture, world, thread, requestId, link } = yield* responderInTurn();
      const waitId = yield* startWait(link);
      const first = yield* world.processOf(world.pi, thread.id);
      yield* first.endTurn("completed", "Pushed, waiting on CI.");
      yield* first.handled;
      yield* world.drain();
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");

      yield* world.drain({ advance: true });
      const woken = yield* world.processOf(world.pi, thread.id);
      expect(woken.prompts.at(-1)).toContain(`Your wait ${waitId} ended.`);
      expect(woken.prompts.at(-1)).toContain("timed out after 2h 0m");
      yield* piTurn(woken, "CI never finished; leaving the PR open.");
      yield* world.drain();
      expect(yield* fixture.regent.request(requestId)).toMatchObject({
        state: "replied",
        outcome: "CI never finished; leaving the PR open.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("ends as lost, killing nothing, when its command never started", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({
        waitRunner: { ...makeFakeWaitRunner().runner, start: () => Effect.die("no fork") },
      });
      const { world } = fixture;
      const a = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* world.wake(world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* world.linkOf(process);
      const waitId = field((yield* link.wait({ command: ["make"] })).text, "wait_id")!;
      yield* process.endTurn("completed", "Building.");
      yield* process.handled;
      yield* world.drain({ advance: true });

      expect(lastPrompt(world, a.id)).toContain(
        `Your wait ${waitId} ended. \`make\` was lost after 2h 0m. Regent never started its command.`,
      );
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

describe("a wait's cancel (#716)", () => {
  /** Thread `a`, still in its turn, with a wait the daemon now watches. */
  const waitingAgent = Effect.gen(function* () {
    const started = yield* agentInTurn();
    const waitId = field(
      (yield* started.link.wait({ command: ["gh", "pr", "checks", "12", "--watch"] })).text,
      "wait_id",
    )!;
    yield* started.world.drain();
    return { ...started, waitId, pid: started.world.waits.runs[0]!.pid };
  });

  it.effect(
    "by its Thread with regent_cancel kills the captured pid's group, and wakes it saying so",
    () =>
      Effect.gen(function* () {
        const { world, a, process, link, waitId, pid } = yield* waitingAgent;
        world.waits.output(waitId, "pending checks: 3");
        const cancelled = yield* link.cancel({ request_id: waitId });
        expect(cancelled.isError).toBe(false);
        expect(field(cancelled.text, "status")).toBe("cancelling");
        yield* process.endTurn("completed", "Cancelled the CI wait.");
        yield* process.handled;
        yield* world.drain();

        expect(world.waits.kills).toEqual([
          { waitId, pid, dir: NodePath.join(world.stateDir, "waits", waitId) },
        ]);
        // The watch heard the command die, but the end is the cancel's.
        const woken = yield* world.processOf(world.pi, a.id);
        expect(woken.prompts.at(-1)).toContain(
          `Your wait ${waitId} ended. \`gh pr checks 12 --watch\` was cancelled after 0s (you cancelled it), so Regent killed its process group.`,
        );
        expect(woken.prompts.at(-1)).toContain("The end of its output:\npending checks: 3");
        yield* piTurn(woken, "OK.");
        yield* world.drain();

        // A second cancel finds it ended, and kills nothing more.
        const again = yield* link.cancel({ request_id: waitId });
        expect(field(again.text, "status")).toBe("already ended");
        yield* world.drain();
        expect(world.waits.kills).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("by its Thread releases the Reply it held, once a turn has read the cancel", () =>
    Effect.gen(function* () {
      const { fixture, world, thread, requestId, link } = yield* responderInTurn();
      const waitId = yield* startWait(link);
      yield* world.drain();
      const first = yield* world.processOf(world.pi, thread.id);
      yield* first.endTurn("completed", "Waiting on CI.");
      yield* first.handled;
      yield* world.drain();
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");

      yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Drop the CI wait." });
      yield* world.drain();
      const second = yield* world.processOf(world.pi, thread.id);
      yield* second.startTurn;
      yield* second.handled;
      expect((yield* (yield* world.linkOf(second)).cancel({ request_id: waitId })).isError).toBe(
        false,
      );
      yield* second.endTurn("completed", "Cancelling it.");
      yield* second.handled;
      yield* world.drain();
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");

      const woken = yield* world.processOf(world.pi, thread.id);
      expect(woken.prompts.at(-1)).toContain("(you cancelled it)");
      yield* piTurn(woken, "Left the PR open.");
      yield* world.drain();
      expect(yield* fixture.regent.request(requestId)).toMatchObject({
        state: "replied",
        outcome: "Left the PR open.",
      });
    }).pipe(Effect.scoped),
  );

  // ADR-0020: any agent may cancel any Thread's wait, and the Thread hears who did.
  it.effect("by another Thread with regent_cancel cancels it, naming that Thread", () =>
    Effect.gen(function* () {
      const { world, a, process, waitId, pid } = yield* waitingAgent;
      yield* process.endTurn("completed", "Waiting.");
      yield* process.handled;
      yield* world.drain();
      const b = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "b" }))
        .thread;
      const other = yield* world.wake(world.pi, b.id);
      yield* other.startTurn;
      yield* other.handled;
      const cancelled = yield* (yield* world.linkOf(other)).cancel({ request_id: waitId });
      expect(cancelled.isError, cancelled.text).toBe(false);
      yield* world.drain();
      expect(world.waits.kills.map((kill) => kill.pid)).toEqual([pid]);
      expect((yield* world.processOf(world.pi, a.id)).prompts.at(-1)).toContain(
        "(alpha:b cancelled it)",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("by the human cancels any Thread's wait, and wakes it saying so", () =>
    Effect.gen(function* () {
      const { world, a, process, waitId, pid } = yield* waitingAgent;
      yield* process.endTurn("completed", "Waiting.");
      yield* process.handled;
      yield* world.drain();

      const { run } = makeCli(world);
      expect(yield* run(["cancel", waitId])).toEqual({
        code: 0,
        stdout: `Cancelling ${waitId}: Regent kills its command, then wakes its Thread.\n`,
        stderr: "",
      });
      yield* world.drain();
      expect(world.waits.kills.map((kill) => kill.pid)).toEqual([pid]);
      expect((yield* world.processOf(world.pi, a.id)).prompts.at(-1)).toContain(
        "was cancelled after 0s (the human cancelled it), so Regent killed its process group.",
      );
      expect(yield* world.dispatch(WaitCancel, { waitId })).toEqual({
        waitId,
        status: "already ended",
      });
      const unknown = yield* world.tryDispatch(WaitCancel, { waitId: "wait-nope" });
      expect(unknown).toMatchObject({ error: { message: "No wait has id wait-nope." } });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "by a stop of its Thread kills it, and tells the Thread once it is next spoken to",
    () =>
      Effect.gen(function* () {
        const { fixture, world, thread, requestId, link } = yield* responderInTurn();
        const waitId = yield* startWait(link);
        yield* world.drain();
        const first = yield* world.processOf(world.pi, thread.id);
        yield* first.endTurn("completed", "Waiting on CI.");
        yield* first.handled;
        yield* world.drain();

        yield* world.verbs.human.stop({ thread: { ref: thread.id }, reason: undefined });
        yield* world.drain();
        expect(world.waits.kills.map((kill) => kill.waitId)).toEqual([waitId]);
        expect((yield* fixture.regent.request(requestId)).state).toBe("cancelled");
        expect((yield* fixture.regent.show(thread.id)).turnState).toBe("idle");

        yield* world.verbs.human.send({ to: { ref: thread.id }, body: "What happened?" });
        yield* world.drain();
        const woken = yield* world.processOf(world.pi, thread.id);
        expect(woken.prompts.at(-1)).toContain(
          `Your wait ${waitId} ended. \`gh pr checks 12 --watch\` was cancelled after 0s (the human stopped you)`,
        );
      }).pipe(Effect.scoped),
  );

  it.effect("by a cancel of the Request its Thread serves, which stops the Thread", () =>
    Effect.gen(function* () {
      const { world, process, link } = yield* agentInTurn();
      const spawned = yield* link.create({ task: "Land the PR.", name: "child" });
      const requestId = field(spawned.text, "request_id")!;
      yield* world.drain();
      const childId = (yield* world.regent.show("child")).id;
      const child = yield* world.processOf(world.pi, childId);
      yield* child.handled;
      const waitId = field(
        (yield* (yield* world.linkOf(child)).wait({ command: ["make"] })).text,
        "wait_id",
      )!;
      yield* world.drain();
      yield* child.endTurn("completed", "Building.");
      yield* child.handled;
      yield* world.drain();
      expect(world.waits.kills).toEqual([]);

      const cancelled = yield* link.cancel({ request_id: requestId });
      expect(field(cancelled.text, "status")).toBe("cancelled");
      yield* process.endTurn("completed", "Called it off.");
      yield* process.handled;
      yield* world.drain();
      expect(world.waits.kills.map((kill) => kill.waitId)).toEqual([waitId]);
    }).pipe(Effect.scoped),
  );

  it.effect("by an archive of its Thread kills it, and wakes nothing", () =>
    Effect.gen(function* () {
      const { world, a, process, waitId } = yield* waitingAgent;
      yield* process.endTurn("completed", "Waiting.");
      yield* process.handled;
      yield* world.drain();
      const prompts = world.pi.processes.flatMap((p) => p.prompts).length;

      yield* world.regent.archive(a.id);
      yield* world.drain();
      expect(world.waits.kills.map((kill) => kill.waitId)).toEqual([waitId]);
      expect(world.pi.processes.flatMap((p) => p.prompts)).toHaveLength(prompts);
    }).pipe(Effect.scoped),
  );
});

describe("Ben sees a Thread's waits (#718)", () => {
  it.effect(
    "`regent show` and its --json list each pending wait's id, command, time running, timeout, and log",
    () =>
      Effect.gen(function* () {
        const { world, a, process, link } = yield* agentInTurn();
        const first = field(
          (yield* link.wait({ command: ["gh", "pr", "checks", "12", "--watch"] })).text,
          "wait_id",
        )!;
        yield* TestClock.adjust(Duration.seconds(30));
        const second = field(
          (yield* link.wait({ command: ["make", "it's"], timeout: "10m" })).text,
          "wait_id",
        )!;
        yield* piTurn(process, "Waiting.");
        yield* world.drain();
        yield* TestClock.adjust(Duration.seconds(222));
        const log = (waitId: string) =>
          NodePath.join(world.stateDir, "waits", waitId, "output.log");

        const shown = yield* world.regent.show(a.id);
        expect(shown.waits).toEqual([
          {
            id: first,
            command: ["gh", "pr", "checks", "12", "--watch"],
            startedAt: expect.any(String),
            timeoutMs: 2 * 60 * 60 * 1000,
            logPath: log(first),
          },
          {
            id: second,
            command: ["make", "it's"],
            startedAt: expect.any(String),
            timeoutMs: 10 * 60 * 1000,
            logPath: log(second),
          },
        ]);

        const { run } = makeCli(world);
        const json = yield* run(["show", "alpha:a", "--json"]);
        expect(JSON.parse(json.stdout).waits).toEqual(shown.waits);
        const text = (yield* run(["show", "alpha:a"])).stdout;
        expect(text).toContain(
          [
            "  Waits            2; `regent cancel <wait-id>` cancels one",
            `    ${first}  running 4m 12s of 2h 0m: gh pr checks 12 --watch`,
            `      log        ${log(first)}`,
            `    ${second}  running 3m 42s of 10m 0s: make 'it'\\''s'`,
            `      log        ${log(second)}`,
          ].join("\n"),
        );

        // An ended wait is no longer listed, and its Message reads as Regent's, about the wait.
        yield* world.waits.end(first, { code: 0 });
        yield* world.drain();
        const after = yield* world.regent.show(a.id);
        expect(after.waits?.map((wait) => wait.id)).toEqual([second]);
        expect(
          after.recentMessages.find((message) => message.id === `wait:${first}`),
        ).toMatchObject({ sender: "regent", senderThreadId: null, waitId: first });
        expect((yield* run(["show", "alpha:a"])).stdout).toContain(`from regent, for ${first}`);
      }).pipe(Effect.scoped),
  );
});
