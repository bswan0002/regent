/**
 * The `post-pr-change` hook (#828): it runs when the pull request on a Thread's branch is found or
 * changes state, once per change, for the Thread that owns the workspace, with the pull request and
 * the state it was in before. Driven over the daemon socket with a fake `gh` and real git checkouts.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { makeCli } from "./cliInProcess.ts";
import { type CreateFixture, piTurn, setupCreate } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";
import { fakeGh, setupPullRequests } from "./pullRequestFixture.ts";

const HOOKED = { config: '[hooks]\npost-pr-change = ["pr"]' };

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

interface Change {
  readonly number: number;
  readonly state: string;
  readonly previousState: string | null;
}

const runsOf = (fixture: CreateFixture) =>
  fixture.world.hooks.runs.filter((run) => run.payload.event === "post-pr-change");

/** Each run so far: its Thread, the pull request, the state before, and the state now. */
const changesOf = (fixture: CreateFixture) =>
  runsOf(fixture).map((run) => {
    const { number, previousState, state } = run.payload["pullRequest"] as Change;
    return [run.payload.thread?.name, number, previousState, state];
  });

describe("post-pr-change", () => {
  it.effect("a turn that opens a pull request runs it once, with the pull request", () =>
    Effect.gen(function* () {
      const { gh, fixture, worker, workerProcess, refresh, after } = yield* setupPullRequests({
        create: HOOKED,
      });
      gh.set({ pulls: [{ number: 7 }] });
      yield* piTurn(workerProcess, "Opened #7.");
      yield* fixture.world.drain();
      expect(runsOf(fixture).map((run) => run.payload)).toEqual([
        expect.objectContaining({
          event: "post-pr-change",
          thread: expect.objectContaining({ id: worker.id, name: "worker" }),
          pullRequest: {
            repo: "acme/widgets",
            number: 7,
            url: "https://github.com/acme/widgets/pull/7",
            title: "Pull 7",
            state: "open",
            previousState: null,
            headBranch: "worker",
            baseBranch: "main",
          },
          depth: 0,
        }),
      ]);
      // Other reads, and an update that leaves its state alone, are no change.
      yield* refresh;
      gh.set({ pulls: [{ number: 7, updatedAt: "2026-02-01T00:00:00Z" }] });
      yield* refresh;
      yield* after("2 minutes");
      expect(runsOf(fixture)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a shared child's pull request runs it for the workspace's owner, mid-turn too", () =>
    Effect.gen(function* () {
      const { gh, fixture, helperProcess, after } = yield* setupPullRequests({ create: HOOKED });
      const { run } = makeCli(fixture.world);
      yield* helperProcess.startTurn;
      gh.set({ pulls: [{ number: 7 }] });
      expect((yield* run(["pr", "refresh", "helper"], { cwd: fixture.alpha })).code).toBe(0);
      yield* after(0);
      expect(changesOf(fixture)).toEqual([["worker", 7, null, "open"]]);
    }).pipe(Effect.scoped),
  );

  it.effect("each state it moves to runs it, with the state before", () =>
    Effect.gen(function* () {
      const { gh, fixture, refresh } = yield* setupPullRequests({ create: HOOKED });
      const now = yield* Clock.currentTimeMillis;
      for (const pull of [
        { isDraft: true },
        {},
        { state: "CLOSED" as const, closedAt: iso(now) },
        {},
        { state: "MERGED" as const, mergedAt: iso(now) },
      ]) {
        gh.set({ pulls: [{ number: 7, ...pull }] });
        yield* refresh;
      }
      expect(changesOf(fixture)).toEqual([
        ["worker", 7, null, "draft"],
        ["worker", 7, "draft", "open"],
        ["worker", 7, "open", "closed"],
        ["worker", 7, "closed", "open"],
        ["worker", 7, "open", "merged"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("a pull request lost sight of and found again unchanged does not run it again", () =>
    Effect.gen(function* () {
      const { gh, fixture, refresh, pullRequestsOf } = yield* setupPullRequests({ create: HOOKED });
      gh.set({ pulls: [{ number: 7 }] });
      yield* refresh;
      gh.set({ pulls: [] });
      yield* refresh;
      expect(yield* pullRequestsOf("worker")).toBeUndefined();
      gh.set({ pulls: [{ number: 7 }] });
      yield* refresh;
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7 }]);
      expect(changesOf(fixture)).toEqual([["worker", 7, null, "open"]]);
      // Another pull request on the branch is a change.
      gh.set({ pulls: [{ number: 8 }] });
      yield* refresh;
      expect(changesOf(fixture).slice(1)).toEqual([["worker", 8, null, "open"]]);
    }).pipe(Effect.scoped),
  );

  it.effect("a daemon restart does not run it again, and reports a merge it missed", () =>
    Effect.gen(function* () {
      const where = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const gh = yield* fakeGh;
      yield* Effect.gen(function* () {
        const { fixture, refresh } = yield* setupPullRequests({
          gh,
          create: { ...where, ...HOOKED },
        });
        gh.set({ pulls: [{ number: 7 }] });
        yield* refresh;
        expect(runsOf(fixture)).toHaveLength(1);
      }).pipe(Effect.scoped);
      const restart = setupCreate({ ...where, ...HOOKED, git: true, github: gh.runner });
      yield* Effect.gen(function* () {
        const fixture = yield* restart;
        yield* fixture.world.drain();
        expect(runsOf(fixture)).toEqual([]);
      }).pipe(Effect.scoped);
      gh.set({
        pulls: [{ number: 7, state: "MERGED", mergedAt: iso(yield* Clock.currentTimeMillis) }],
      });
      const fixture = yield* restart;
      yield* fixture.world.drain({ advance: true });
      expect(changesOf(fixture)).toEqual([["worker", 7, "open", "merged"]]);
    }).pipe(Effect.scoped),
  );

  it.effect("regent hooks test shows the Thread's last change", () =>
    Effect.gen(function* () {
      const { gh, fixture, refresh } = yield* setupPullRequests({ create: HOOKED });
      const { run, json } = makeCli(fixture.world);
      const at = { cwd: fixture.alpha };
      const test = (thread: string) => ["hooks", "test", "post-pr-change", thread];
      gh.set({ pulls: [{ number: 7, isDraft: true }] });
      yield* refresh;
      gh.set({ pulls: [{ number: 7 }] });
      yield* refresh;
      expect((yield* json(test("worker"), at)).hooks[0].input).toMatchObject({
        pullRequest: { number: 7, state: "open", previousState: "draft", baseBranch: "main" },
      });
      expect(yield* run(test("helper"), at)).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("no pull request change"),
      });
    }).pipe(Effect.scoped),
  );
});
