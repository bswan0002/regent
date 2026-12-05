/**
 * `regent archive --if-idle` (#174), driven over the daemon socket as the CLI drives it, and the
 * CLI itself run in-process (`cliInProcess.ts`). Fake pi drivers play every Thread. A hook may run
 * it more than once (ADR-0015), so it never archives a Thread with work outstanding and is a no-op
 * on one already archived.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { ArchiveResult } from "../src/threads/operations.ts";
import { setupAttach } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { type DelegateFixture, piTurn, setupDelegate, single } from "./delegateFixture.ts";

const ifIdle = (fixture: DelegateFixture, threadId: string) =>
  fixture.world.regent.archive(threadId, { ifIdle: true });

/** What keeps each Thread live, as `[thread, kind]`. */
const busy = (result: ArchiveResult) => result.busy.map((item) => [item.thread, item.kind]);

/** A Thread with a live process and adapter, idle after its first turn. */
const agent = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const thread = (yield* fixture.world.verbs.human.create({
      where: { project: "alpha" },
      name: name,
    })).thread;
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

describe("archive --if-idle", () => {
  it.effect("archives an idle Thread and its idle children as archive does", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      expect((yield* lead.link.delegate({ task: "Check it.", name: "kid" })).isError).toBe(false);
      yield* fixture.world.drain();
      const kid = yield* fixture.regent.show("kid");
      const kidProcess = yield* fixture.world.processOf(fixture.world.pi, kid.id);
      expect(kidProcess.prompts).toHaveLength(1);
      yield* piTurn(kidProcess, "Checked.");
      // The Reply wakes lead; it reads it and is idle again.
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      yield* piTurn(lead.process, "Noted.");

      const result = yield* ifIdle(fixture, lead.thread.id);
      expect(result.outcome).toBe("archived");
      expect(result.busy).toEqual([]);
      expect(result.archived.map((thread) => thread.name)).toEqual(["kid", "lead"]);
      yield* fixture.world.drain();
      expect([lead.process, kidProcess].map((process) => process.stopRequested)).toEqual([
        true,
        true,
      ]);
      expect(yield* fixture.regent.list()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a tree with a turn running and Requests open alone, and says why", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      const reply = yield* lead.link.delegate({ task: "Write the changelog.", name: "kid" });
      expect(reply.isError).toBe(false);
      yield* fixture.world.drain();
      const kid = yield* fixture.regent.show("kid");
      const kidProcess = yield* fixture.world.processOf(fixture.world.pi, kid.id);
      expect(kidProcess.prompts).toHaveLength(1);
      yield* kidProcess.startTurn;
      yield* kidProcess.handled;

      const result = yield* ifIdle(fixture, lead.thread.id);
      expect(result.outcome).toBe("busy");
      expect(result.archived).toEqual([]);
      expect(busy(result)).toEqual([
        ["alpha/kid", "working"],
        ["alpha/kid", "incoming-requests"],
        ["alpha/lead", "outgoing-requests"],
      ]);
      expect(result.busy.map((item) => item.reason)).toEqual([
        "alpha/kid is mid-turn.",
        "alpha/kid has 1 open Request to answer.",
        "alpha/lead waits on 1 open Request it sent.",
      ]);
      expect(result.busy[0]!.id).toBe(kid.id);
      // Nothing changed: both live, the Request open, no process told to stop.
      expect((yield* fixture.regent.list()).map((thread) => thread.name).sort()).toEqual([
        "kid",
        "lead",
      ]);
      expect((yield* fixture.regent.requests()).map((request) => request.state)).toEqual(["open"]);
      yield* fixture.world.drain();
      expect(kidProcess.stopRequested).toBe(false);

      // The same command on kid alone names kid's reasons only.
      expect(busy(yield* ifIdle(fixture, kid.id))).toEqual([
        ["alpha/kid", "working"],
        ["alpha/kid", "incoming-requests"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves an idle Thread with Messages still in its inbox alone", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const a = yield* agent(fixture, "a");
      const b = yield* agent(fixture, "b");
      // The first Message spends b's one wake; the second is held until the human speaks.
      expect((yield* a.link.send({ to: "b", body: "Look at this." })).isError).toBe(false);
      yield* fixture.world.drain();
      expect(b.process.prompts).toHaveLength(2);
      yield* piTurn(b.process, "Looked.");
      expect((yield* a.link.send({ to: "b", body: "And this." })).isError).toBe(false);
      expect(yield* fixture.regent.show("b")).toMatchObject({ turnState: "idle", heldCount: 1 });

      const result = yield* ifIdle(fixture, b.thread.id);
      expect(result.busy.map((item) => item.reason)).toEqual([
        "alpha/b has 1 undelivered Message.",
      ]);
      expect((yield* fixture.regent.show("b")).archivedAt).toBeNull();
    }).pipe(Effect.scoped),
  );

  // An older client, which does not wait for a TUI to close (#513), as a hook without --force.
  it.effect("leaves an attached Thread alone rather than refusing", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      const result = yield* regent.archive(thread.id, { ifIdle: true });
      expect(result.outcome).toBe("busy");
      expect(result.busy.map((item) => item.kind)).toEqual(["attached"]);
      expect((yield* regent.show(thread.id)).archivedAt).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a Thread whose TUI closed mid-turn alone while its continuation runs", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { regent, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      // The block closed mid-turn: what a post-detach hook runs right after.
      yield* wrapper.exited(129);

      const result = yield* regent.archive(thread.id, { ifIdle: true });
      expect(result.outcome).toBe("busy");
      for (const item of result.busy) expect(["inbox", "working"]).toContain(item.kind);
      expect((yield* regent.show(thread.id)).archivedAt).toBeNull();

      // Once the continuation's turn ends, the same command archives it.
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      yield* piTurn(fake.latest, "Finished.");
      expect((yield* regent.archive(thread.id, { ifIdle: true })).outcome).toBe("archived");
    }).pipe(Effect.scoped),
  );

  // An older client, as above.
  it.effect("leaves an idle parent alone while a child below it is attached", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread: lead } = yield* idleThread;
      const kid = single(
        (yield* verbs.human.delegate({
          where: { project: "alpha" },
          task: "Investigate.",
          name: "kid",
          parent: { ref: lead.id },
        })).delegated,
      );
      yield* drain();
      const kidProcess = fake.processes.findLast((p) => p.spec.threadId === kid.thread.id)!;
      expect(kidProcess.prompts).toHaveLength(1);
      yield* piTurn(kidProcess, "Halfway.", "interrupted");
      yield* attachRunning(kid.thread.id);

      const result = yield* regent.archive(lead.id, { ifIdle: true });
      expect(result.outcome).toBe("busy");
      expect(busy(result)).toContainEqual(["alpha/kid", "attached"]);
      expect((yield* regent.show(lead.id)).archivedAt).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("succeeds unchanged on a Thread already archived, so a replay is harmless", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const thread = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "advisor",
      })).thread;
      expect((yield* ifIdle(fixture, thread.id)).outcome).toBe("archived");
      const again = yield* ifIdle(fixture, thread.id);
      expect(again).toEqual({
        outcome: "already-archived",
        archived: [],
        failedMessages: [],
        busy: [],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("the CLI says why and exits 2 when busy, and 0 once archived or already archived", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { run } = makeCli(fixture.world);
      const cli = (...args: ReadonlyArray<string>) => run(args, { cwd: fixture.alpha });
      const advisor = yield* agent(fixture, "advisor");
      yield* fixture.world.verbs.human.send({
        to: { ref: advisor.thread.id },
        body: "One more thing.",
      });
      yield* fixture.world.drain();
      expect(advisor.process.prompts).toHaveLength(2);
      yield* advisor.process.startTurn;
      yield* advisor.process.handled;

      const busy = yield* cli("archive", "--if-idle", advisor.thread.id);
      expect(busy).toMatchObject({
        code: 2,
        stderr: "",
        stdout: `Left alpha/advisor (${advisor.thread.id}) live: it has work outstanding.\n  alpha/advisor is mid-turn.\n`,
      });
      const json = yield* cli("archive", "--if-idle", advisor.thread.id, "--json");
      expect(json.code).toBe(2);
      expect(JSON.parse(json.stdout)).toMatchObject({
        outcome: "busy",
        busy: [{ id: advisor.thread.id, thread: "alpha/advisor", kind: "working" }],
      });

      yield* advisor.process.endTurn("completed", "Done.");
      yield* advisor.process.handled;
      const archived = yield* cli("archive", "--if-idle", advisor.thread.id);
      expect(archived.code).toBe(0);
      expect(archived.stdout).toMatch(/^Archived alpha\/advisor /);
      const again = yield* cli("archive", "--if-idle", advisor.thread.id, "--json");
      expect(again.code).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({ outcome: "already-archived" });
      // Without --if-idle, archiving twice is still an error.
      expect(yield* cli("archive", advisor.thread.id)).toMatchObject({
        code: 1,
        stderr: `regent: Thread alpha/advisor (${advisor.thread.id}) is already archived.\n`,
      });
    }).pipe(Effect.scoped),
  );
});
