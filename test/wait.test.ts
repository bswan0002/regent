/**
 * `regent wait` (#387), run in-process against a daemon with fake pi children: it prints each
 * ending as the daemon's stream brings it, and exits with a code that says how the wait ended.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { makeCli } from "./cliInProcess.ts";
import {
  type DelegateFixture,
  piTurn,
  setupDelegate,
  single,
  startedBatch,
} from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";

/** The user delegates one task to a child named `name`, whose process has the Request. */
const delegated = (fixture: DelegateFixture, name = "a") =>
  Effect.gen(function* () {
    const result = single(
      (yield* fixture.world.verbs.human.delegate({
        where: { project: "alpha" },
        task: "Find the bug.",
        name,
      })).delegated,
    );
    const process = yield* fixture.world.processOf(fixture.world.pi, result.thread.id);
    yield* fixture.world.drain();
    expect(process.prompts).toHaveLength(1);
    return { requestId: result.requestId, threadId: result.thread.id, process };
  });

const waiting = (requestId: string) => ({
  to: "stderr",
  text: `Waiting for Request ${requestId}. Ctrl-C stops.`,
});

describe("regent wait", () => {
  it.effect(
    "on an open Request, prints the Reply once its responder's turn ends, and exits 0",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { requestId, process } = yield* delegated(fixture);
        const wait = yield* makeCli(fixture.world).start(["wait", requestId]);
        expect(yield* wait.next).toEqual(waiting(requestId));

        yield* piTurn(process, "The bug is in parser.ts.");
        yield* fixture.world.drain();
        expect(yield* wait.result).toEqual({
          code: 0,
          stdout: `Request ${requestId} to alpha:a replied:\nThe bug is in parser.ts.\n`,
          stderr: `${waiting(requestId).text}\n`,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("on a batch of 3, prints each ending as it arrives, and exits 0 after the third", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const batch = startedBatch(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          targets: ["a", "b", "c"].map((name) => ({ task: `Task ${name}.`, name })),
          wake: "each",
        })).delegated,
      );
      const processes = yield* Effect.forEach(batch.children, (child) =>
        fixture.world.processOf(fixture.world.pi, child.thread.id),
      );
      yield* fixture.world.drain();
      const wait = yield* makeCli(fixture.world).start(["wait", batch.batchId, "--json"]);

      for (const [index, name] of ["a", "b", "c"].entries()) {
        yield* piTurn(processes[index]!, `Result ${name}.`);
        yield* fixture.world.drain();
        const line = yield* wait.next;
        expect(line.to).toBe("stdout");
        expect(JSON.parse(line.text)).toMatchObject({
          id: batch.children[index]!.requestId,
          batchId: batch.batchId,
          responder: `alpha:${name}`,
          state: "replied",
          outcome: `Result ${name}.`,
        });
      }
      expect((yield* wait.result).code).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("with --timeout, exits 2 once it passes, and lists the Request still open", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { requestId } = yield* delegated(fixture);
      const wait = yield* makeCli(fixture.world).start(["wait", requestId, "--timeout", "1s"]);
      expect(yield* wait.next).toEqual(waiting(requestId));

      yield* TestClock.adjust("1 second");
      expect(yield* wait.result).toEqual({
        code: 2,
        stdout: `Timed out after 1s; still open: ${requestId}.\n`,
        stderr: `${waiting(requestId).text}\n`,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("on a Request that has already ended, exits 0 at once with its outcome", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { requestId, process } = yield* delegated(fixture);
      yield* piTurn(process, "Done already.");
      yield* fixture.world.drain();

      const json = yield* makeCli(fixture.world).run(["wait", requestId, "--json"]);
      expect(json).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(json.stdout)).toMatchObject({
        id: requestId,
        state: "replied",
        outcome: "Done already.",
      });
      expect(yield* makeCli(fixture.world).run(["wait", requestId])).toEqual({
        code: 0,
        stdout: `Request ${requestId} to alpha:a replied:\nDone already.\n`,
        stderr: "",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("prints `failed` and exits 0 when its responder is archived mid-wait", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { requestId, threadId } = yield* delegated(fixture);
      const wait = yield* makeCli(fixture.world).start(["wait", requestId]);
      expect(yield* wait.next).toEqual(waiting(requestId));

      yield* fixture.world.regent.archive(threadId);
      yield* fixture.world.drain();
      const result = yield* wait.result;
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(
        new RegExp(
          `^Request ${requestId} to alpha:a failed, by regent: alpha:a was archived before it replied\\.`,
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("carries on across a daemon restart, and prints the later ending", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const first = yield* Scope.make();
      const before = yield* setupDelegate({
        ...dirs,
      }).pipe(Scope.provide(first));
      const { requestId, threadId } = yield* delegated(before);
      // The real clock, so its reconnect retries run while the next daemon boots.
      const wait = yield* TestClock.withLive(makeCli(dirs).start(["wait", requestId]));
      expect(yield* wait.next).toEqual(waiting(requestId));
      yield* Scope.close(first, Exit.void);

      const after = yield* setupDelegate({
        ...dirs,
      });
      expect(yield* wait.next).toEqual({
        to: "stderr",
        text: `Still waiting for Request ${requestId}. Ctrl-C stops.`,
      });
      yield* after.world.regent.archive(threadId);
      yield* after.world.drain();
      const result = yield* wait.result;
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`Request ${requestId} to alpha:a failed, by regent:`);
    }).pipe(Effect.scoped),
  );

  // ADR-0020: an agent's shell waits as the user's does.
  it.effect("waits in an agent's shell, as in the user's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { requestId } = yield* delegated(fixture);
      const env = { REGENT_THREAD: "thread-1", REGENT_TOKEN: "k", CLAUDE_CODE_SESSION_ID: "s" };
      const wait = yield* makeCli(fixture.world).start(["wait", requestId, "--timeout", "1s"], {
        env,
      });
      expect(yield* wait.next).toEqual(waiting(requestId));
      yield* TestClock.adjust("1 second");
      expect(yield* wait.result).toMatchObject({ code: 2 });
    }).pipe(Effect.scoped),
  );

  it.effect("exits 1 for a --timeout that is not a duration", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { requestId } = yield* delegated(fixture);
      expect(yield* makeCli(fixture.world).run(["wait", requestId, "--timeout", "30"])).toEqual({
        code: 1,
        stdout: "",
        stderr:
          "regent: --timeout 30 is not a duration. Give a number and a unit (ms, s, m, or h), such as 30s or 5m.\n",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("exits 1 for an id that names no Request or batch", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      expect(yield* makeCli(fixture.world).run(["wait", "nope"])).toEqual({
        code: 1,
        stdout: "",
        stderr: "regent: No Request or batch nope.\n",
      });
    }).pipe(Effect.scoped),
  );
});
