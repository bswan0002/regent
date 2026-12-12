/**
 * Pull request badges' Daemon side (#792, #807), over the socket with real git checkouts and a fake
 * `gh` that answers as GitHub's API does and never reaches the network.
 *
 * Discovery: a workspace's branch is looked up across states as soon as its workspace is ready, so a
 * pull request merged before regent first looked shows merged; an open one wins over a newer closed
 * one; a fork's same-named head is not taken; a pull request finished before the Thread was made is
 * not taken; and a remote on a GitHub Enterprise host is looked up on that host.
 *
 * When it reads: a Thread's turn end, and `regent pr refresh`, read past the cache. Each minute's
 * sweep reads an active open pull request, a quiet one every five minutes, a closed one every
 * fifteen until a day after its close, and a merged one never; a branch with no pull request is
 * looked up again after half an hour. A failed read backs off from 20 seconds and keeps the badge.
 */
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { PullRequestsRefresh } from "../src/pullRequests/operations.ts";
import { statePaths } from "../src/paths.ts";
import { makeCli } from "./cliInProcess.ts";
import { piTurn } from "./createFixture.ts";
import { setupPullRequests } from "./pullRequestFixture.ts";

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const syncedEvents = (stateDir: string, threadId: string) => {
  const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database, { readOnly: true });
  try {
    return db
      .prepare("SELECT count(*) AS n FROM events WHERE thread_id = ? AND event_type = ?")
      .get(threadId, "pull-requests.synced")!["n"];
  } finally {
    db.close();
  }
};

const pr7 = (state: "open" | "draft" | "merged" | "closed", host = "github.com") => ({
  repo: "acme/widgets",
  number: 7,
  state,
  url: `https://${host}/acme/widgets/pull/7`,
});

describe("pull request discovery", () => {
  it.effect("a pull request merged before regent first looked shows merged", () =>
    Effect.gen(function* () {
      const { pullRequestsOf } = yield* setupPullRequests({
        state: (now) => ({
          pulls: [{ number: 7, state: "MERGED", mergedAt: iso(now + 1000), updatedAt: iso(now) }],
        }),
      });
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("merged")]);
      expect(yield* pullRequestsOf("helper")).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "an open pull request wins over a newer closed one, and a fork's head is not taken",
    () =>
      Effect.gen(function* () {
        const { gh, refresh, pullRequestsOf } = yield* setupPullRequests();
        const now = yield* Clock.currentTimeMillis;
        gh.set({
          pulls: [
            { number: 9, state: "CLOSED", closedAt: iso(now), updatedAt: iso(now + 2000) },
            { number: 7, state: "OPEN", updatedAt: iso(now) },
            // Same branch name, another fork, newer still.
            { number: 11, state: "OPEN", headRepo: "someone/widgets", updatedAt: iso(now + 3000) },
          ],
        });
        yield* refresh;
        expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
        // With none open, the most recently updated.
        gh.set({
          pulls: [
            { number: 7, state: "CLOSED", closedAt: iso(now), updatedAt: iso(now) },
            { number: 5, state: "MERGED", mergedAt: iso(now), updatedAt: iso(now + 1000) },
          ],
        });
        yield* refresh;
        expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 5, state: "merged" }]);
      }).pipe(Effect.scoped),
  );

  it.effect("a pull request finished before the Thread was made is not taken", () =>
    Effect.gen(function* () {
      const { pullRequestsOf } = yield* setupPullRequests({
        state: (now) => ({
          pulls: [
            {
              number: 7,
              state: "MERGED",
              mergedAt: iso(now - 86_400_000),
              updatedAt: iso(now - 86_400_000),
            },
          ],
        }),
      });
      expect(yield* pullRequestsOf("worker")).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("a remote on a GitHub Enterprise host is looked up on that host", () =>
    Effect.gen(function* () {
      const host = "code.acme.test";
      const { gh, pullRequestsOf } = yield* setupPullRequests({
        remote: `git@${host}:acme/widgets.git`,
        state: () => ({ hosts: [host], pulls: [{ number: 7, host }] }),
      });
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open", host)]);
      const hostnames = gh.calls().map((call) => call[call.indexOf("--hostname") + 1]);
      expect(new Set(hostnames)).toEqual(new Set([host]));
    }).pipe(Effect.scoped),
  );
});

describe("pull request refreshes", () => {
  it.effect("a Thread's turn end reads past the cache, a shared child's for its owner", () =>
    Effect.gen(function* () {
      const { gh, fixture, workerProcess, helperProcess, pullRequestsOf } =
        yield* setupPullRequests();
      gh.set({ pulls: [{ number: 7 }] });
      // No clock moves: the turn's end reads it, though the cache holds "no pull request".
      yield* piTurn(workerProcess, "Opened #7.");
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
      gh.set({ pulls: [{ number: 7, isDraft: true }] });
      yield* piTurn(helperProcess, "Marked it draft.");
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("draft")]);
    }).pipe(Effect.scoped),
  );

  it.effect("a tool call refreshes nothing: only the turn's end does", () =>
    Effect.gen(function* () {
      const { gh, fixture, workerProcess } = yield* setupPullRequests();
      yield* workerProcess.startTurn;
      const before = gh.reads();
      yield* workerProcess.activity({
        kind: "tool-started",
        tool: "bash",
        summary: JSON.stringify({ command: "gh pr create --fill" }),
      });
      yield* workerProcess.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* workerProcess.handled;
      yield* fixture.world.drain();
      expect(gh.reads() - before).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a refresh names the workspaces it refreshes: a shared child's owner, or a project's",
    () =>
      Effect.gen(function* () {
        const { fixture, worker, helper } = yield* setupPullRequests();
        const owner = [{ threadId: worker.id, name: "worker" }];
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, {}, helper.id)).toEqual({
          workspaces: owner,
        });
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, {})).toEqual({
          workspaces: owner,
        });
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, { project: "alpha" })).toEqual({
          workspaces: owner,
        });
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, { project: "beta" })).toEqual({
          workspaces: [],
        });
      }).pipe(Effect.scoped),
  );

  it.effect("regent pr refresh reads a Thread's workspace, or every one, at once", () =>
    Effect.gen(function* () {
      const { gh, fixture, pullRequestsOf } = yield* setupPullRequests();
      const { run } = makeCli(fixture.world);
      const at = { cwd: fixture.alpha };
      gh.set({ pulls: [{ number: 7 }] });
      expect(yield* run(["pr", "refresh", "helper"], at)).toEqual({
        code: 0,
        stdout: "Refreshing the pull requests of worker's workspace.\n",
        stderr: "",
      });
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
      gh.set({ pulls: [{ number: 7, isDraft: true }] });
      expect((yield* run(["pr", "refresh"], at)).code).toBe(0);
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("draft")]);
    }).pipe(Effect.scoped),
  );

  it.effect("a read that changes nothing records nothing", () =>
    Effect.gen(function* () {
      const { gh, fixture, worker, refresh } = yield* setupPullRequests();
      gh.set({ pulls: [{ number: 7 }] });
      yield* refresh;
      yield* refresh;
      expect(syncedEvents(fixture.world.stateDir, worker.id)).toBe(1);
      // A title or update time is part of the snapshot, as in t3code.
      gh.set({ pulls: [{ number: 7, updatedAt: "2026-02-01T00:00:00Z" }] });
      yield* refresh;
      expect(syncedEvents(fixture.world.stateDir, worker.id)).toBe(2);
    }).pipe(Effect.scoped),
  );
});

describe("pull request cadence", () => {
  it.effect("an active open pull request is read each minute, a quiet one every five", () =>
    Effect.gen(function* () {
      const { gh, refresh, minutesThatRead } = yield* setupPullRequests();
      const now = yield* Clock.currentTimeMillis;
      gh.set({ pulls: [{ number: 7, updatedAt: iso(now) }] });
      yield* refresh;
      expect(yield* minutesThatRead(3)).toEqual([1, 2, 3]);
      // Nobody has touched it for half an hour.
      gh.set({ pulls: [{ number: 7, updatedAt: iso(now - 31 * 60_000) }] });
      yield* refresh;
      expect(yield* minutesThatRead(10)).toEqual([5, 10]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a closed pull request is read every fifteen minutes for a day, a merged one never",
    () =>
      Effect.gen(function* () {
        const { gh, refresh, after, minutesThatRead, pullRequestsOf } = yield* setupPullRequests();
        const now = yield* Clock.currentTimeMillis;
        gh.set({
          pulls: [{ number: 7, state: "CLOSED", closedAt: iso(now), updatedAt: iso(now) }],
        });
        yield* refresh;
        expect(yield* pullRequestsOf("worker")).toEqual([pr7("closed")]);
        expect(yield* minutesThatRead(30)).toEqual([15, 30]);
        // A day after its close, no more.
        yield* after("24 hours");
        expect(yield* minutesThatRead(30)).toEqual([]);
        // Reopened and merged: a refresh reads it, the sweep never again.
        gh.set({
          pulls: [{ number: 7, state: "MERGED", mergedAt: iso(now + 86_400_000) }],
        });
        yield* refresh;
        expect(yield* pullRequestsOf("worker")).toEqual([pr7("merged")]);
        expect(yield* minutesThatRead(60)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("a branch with no pull request is looked up again after half an hour", () =>
    Effect.gen(function* () {
      const { gh, minutesThatRead, pullRequestsOf } = yield* setupPullRequests();
      // The first sweep takes its lookup from the cache the workspace's first lookup filled.
      expect(yield* minutesThatRead(30)).toEqual([]);
      gh.set({ pulls: [{ number: 7 }] });
      // Found, it is read each minute while open.
      expect(yield* minutesThatRead(2)).toEqual([1, 2]);
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
    }).pipe(Effect.scoped),
  );

  it.effect("a failed read backs off from 20 seconds and keeps the badge", () =>
    Effect.gen(function* () {
      const { gh, refresh, minutesThatRead, pullRequestsOf } = yield* setupPullRequests();
      const now = yield* Clock.currentTimeMillis;
      gh.set({ pulls: [{ number: 7, updatedAt: iso(now) }] });
      yield* refresh;
      gh.set({ pulls: [], answer: { status: 502, body: { message: "Bad Gateway" } } });
      // Cached failures for 20s, 40s, 80s, 160s, 320s: each minute's sweep asks the cache.
      expect(yield* minutesThatRead(14)).toEqual([1, 2, 3, 5, 8, 14]);
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
      // An explicit refresh reads past the backoff.
      gh.set({ pulls: [{ number: 7, isDraft: true, updatedAt: iso(now) }] });
      yield* refresh;
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("draft")]);
    }).pipe(Effect.scoped),
  );

  it.effect("a missing login or an outage never turns a pull request closed", () =>
    Effect.gen(function* () {
      const { gh, refresh, minutesThatRead, pullRequestsOf } = yield* setupPullRequests();
      const now = yield* Clock.currentTimeMillis;
      gh.set({ pulls: [{ number: 7, updatedAt: iso(now) }] });
      yield* refresh;
      gh.set({ pulls: [], offline: "error connecting to api.github.com" });
      yield* refresh;
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
      gh.set({
        pulls: [],
        offline: "To get started with GitHub CLI, please run:  gh auth login",
      });
      yield* refresh;
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
      // Unavailable: read on the slow cadence, every fifteen minutes.
      expect(yield* minutesThatRead(15)).toEqual([15]);
      expect(yield* pullRequestsOf("worker")).toEqual([pr7("open")]);
    }).pipe(Effect.scoped),
  );
});
