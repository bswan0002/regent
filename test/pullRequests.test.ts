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
// @effect-diagnostics nodeBuiltinImport:off -- The fake gh reads its state from a file the test writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { ghRunner } from "../src/pullRequests/github.ts";
import { PullRequestsRefresh } from "../src/pullRequests/operations.ts";
import { statePaths } from "../src/paths.ts";
import { makeCli } from "./cliInProcess.ts";
import { gitIn, piTurn, setupDelegate, single } from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";

interface FakePull {
  readonly number: number;
  /** Defaults to github.com. */
  readonly host?: string;
  /** The base repository, owner/name. Defaults to acme/widgets. */
  readonly repo?: string;
  /** The head branch. Defaults to worker. */
  readonly head?: string;
  /** The head repository, owner/name. Defaults to the base. */
  readonly headRepo?: string;
  readonly state?: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft?: boolean;
  readonly updatedAt?: string;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
}

interface FakeState {
  readonly pulls: ReadonlyArray<FakePull>;
  /** Hosts `gh auth status` knows. */
  readonly hosts?: ReadonlyArray<string>;
  /** Every `gh api` call answers this HTTP status, headers, and body instead. */
  readonly answer?: {
    readonly status: number;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body: unknown;
  };
  /** Every `gh api` call fails before any HTTP answer, printing this to stderr. */
  readonly offline?: string;
}

/**
 * A fake `gh`: `gh api --hostname H --include graphql` answers t3code's `PullRequestsByHead` query
 * from the pull requests the test lists, filtered by host, repository, head, and the states the
 * query asks for, newest first; `gh auth status --hostname H` succeeds for the hosts it lists. It
 * prints the status line and headers before the body, as `--include` does, and logs each call.
 */
const fakeGh = Effect.gen(function* () {
  const dir = yield* tempStateDir;
  const gh = NodePath.join(dir, "gh");
  const stateFile = NodePath.join(dir, "state.json");
  const callsFile = NodePath.join(dir, "calls");
  NodeFS.writeFileSync(
    gh,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[0] === "auth") process.exit((state.hosts ?? []).includes(args[3]) ? 0 : 1);
const answer = (status, body, headers = {}) => {
  process.stdout.write(
    "HTTP/2.0 " + status + " X\\r\\nContent-Type: application/json\\r\\n" +
      Object.entries(headers).map(([key, value]) => key + ": " + value + "\\r\\n").join("") +
      "\\r\\n" + JSON.stringify(body),
  );
  if (status >= 300) process.stderr.write("gh: HTTP " + status + "\\n");
  process.exit(status >= 300 ? 1 : 0);
};
if (state.offline) {
  process.stderr.write(state.offline + "\\n");
  process.exit(1);
}
if (state.answer) answer(state.answer.status, state.answer.body, state.answer.headers);
const host = args[2];
const rest = args.slice(4);
if (rest[0] !== "graphql") answer(404, { message: "Not Found" });
const fields = {};
for (let i = 1; i < rest.length; i += 2) {
  const at = rest[i + 1].indexOf("=");
  fields[rest[i + 1].slice(0, at)] = rest[i + 1].slice(at + 1);
}
const states = /states: \\[([A-Z, ]+)\\]/.exec(fields.query)[1].split(", ");
const repo = fields.owner + "/" + fields.name;
const nodes = state.pulls
  .filter((pull) => (pull.host ?? "github.com") === host && (pull.repo ?? "acme/widgets") === repo)
  .filter((pull) => (pull.head ?? "worker") === fields.head)
  .filter((pull) => states.includes(pull.state ?? "OPEN"))
  .sort((a, b) => b.number - a.number)
  .map((pull) => {
    const headRepo = pull.headRepo ?? repo;
    return {
      number: pull.number,
      title: "Pull " + pull.number,
      url: "https://" + host + "/" + repo + "/pull/" + pull.number,
      baseRefName: "main",
      headRefName: pull.head ?? "worker",
      state: pull.state ?? "OPEN",
      isDraft: pull.isDraft ?? false,
      mergedAt: pull.mergedAt ?? null,
      closedAt: pull.closedAt ?? pull.mergedAt ?? null,
      updatedAt: pull.updatedAt ?? "2026-01-01T00:00:00Z",
      isCrossRepository: headRepo !== repo,
      headRepository: { name: headRepo.split("/")[1], nameWithOwner: headRepo },
      headRepositoryOwner: { __typename: "User", login: headRepo.split("/")[0] },
    };
  });
answer(200, { data: { repository: { pullRequests: { nodes } } } });
`,
    { mode: 0o755 },
  );
  const set = (state: FakeState) => NodeFS.writeFileSync(stateFile, JSON.stringify(state));
  set({ pulls: [] });
  const calls = (): ReadonlyArray<ReadonlyArray<string>> =>
    NodeFS.existsSync(callsFile)
      ? NodeFS.readFileSync(callsFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as ReadonlyArray<string>)
      : [];
  return {
    runner: ghRunner({ gh }),
    set,
    calls,
    /** How many pull request lookups reached GitHub. */
    reads: () => calls().filter((call) => call[0] === "api").length,
  };
});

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

/**
 * alpha with an `origin` remote, an isolated `worker` and its shared child `helper`. `pulls` are on
 * GitHub before the worker's workspace is made.
 */
const setup = (
  options: {
    readonly remote?: string;
    readonly state?: (now: number) => FakeState;
  } = {},
) =>
  Effect.gen(function* () {
    const gh = yield* fakeGh;
    const startedAt = yield* Clock.currentTimeMillis;
    if (options.state !== undefined) gh.set(options.state(startedAt));
    const fixture = yield* setupDelegate({ git: true, github: gh.runner });
    const alpha = NodePath.join(fixture.world.root, "alpha");
    gitIn(alpha, "remote", "add", "origin", options.remote ?? "git@github.com:acme/widgets.git");
    const worker = single(
      yield* fixture.world.dispatch("thread.delegate", {
        project: "alpha",
        task: "Open a pull request.",
        isolation: "isolated",
        name: "worker",
      }),
    );
    yield* fixture.regent.settled(worker.thread.id);
    const helper = single(
      yield* fixture.world.dispatch(
        "thread.delegate",
        { project: "alpha", task: "Help.", isolation: "shared", name: "helper" },
        worker.thread.id,
      ),
    );
    const workerProcess = yield* fixture.world.processOf(fixture.world.pi, worker.thread.id);
    const helperProcess = yield* fixture.world.processOf(fixture.world.pi, helper.thread.id);
    // The workspace's first lookup, as it became ready.
    yield* fixture.world.drain();
    /** Refreshes the worker's workspace now, as `regent pr refresh worker` does, and waits for it. */
    const refresh = Effect.gen(function* () {
      yield* fixture.world.dispatch(PullRequestsRefresh, {}, worker.thread.id);
      yield* fixture.world.drain();
    });
    /** Moves the clock on, and runs the sweeps that come due. */
    const after = (duration: Duration.Input) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(duration);
        yield* fixture.world.drain();
      });
    /** Each minute's sweep for `minutes` minutes: the minutes, counted from 1, that read GitHub. */
    const minutesThatRead = (minutes: number) =>
      Effect.gen(function* () {
        const read: Array<number> = [];
        for (let minute = 1; minute <= minutes; minute++) {
          const before = gh.reads();
          yield* after("1 minute");
          if (gh.reads() > before) read.push(minute);
        }
        return read;
      });
    const pullRequestsOf = (ref: string) =>
      fixture.regent.show(ref).pipe(Effect.map((detail) => detail.pullRequests));
    return {
      gh,
      fixture,
      worker: worker.thread,
      helper: helper.thread,
      workerProcess,
      helperProcess,
      refresh,
      after,
      minutesThatRead,
      pullRequestsOf,
    };
  });

const pr7 = (state: "open" | "draft" | "merged" | "closed", host = "github.com") => ({
  repo: "acme/widgets",
  number: 7,
  state,
  url: `https://${host}/acme/widgets/pull/7`,
});

describe("pull request discovery", () => {
  it.effect("a pull request merged before regent first looked shows merged", () =>
    Effect.gen(function* () {
      const { pullRequestsOf } = yield* setup({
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
        const { gh, refresh, pullRequestsOf } = yield* setup();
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
      const { pullRequestsOf } = yield* setup({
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
      const { gh, pullRequestsOf } = yield* setup({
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
      const { gh, fixture, workerProcess, helperProcess, pullRequestsOf } = yield* setup();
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
      const { gh, fixture, workerProcess } = yield* setup();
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
        const { fixture, worker, helper } = yield* setup();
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
      const { gh, fixture, pullRequestsOf } = yield* setup();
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
      const { gh, fixture, worker, refresh } = yield* setup();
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
      const { gh, refresh, minutesThatRead } = yield* setup();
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
        const { gh, refresh, after, minutesThatRead, pullRequestsOf } = yield* setup();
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
      const { gh, minutesThatRead, pullRequestsOf } = yield* setup();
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
      const { gh, refresh, minutesThatRead, pullRequestsOf } = yield* setup();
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
      const { gh, refresh, minutesThatRead, pullRequestsOf } = yield* setup();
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
