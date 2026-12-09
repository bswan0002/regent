/**
 * Pull request badges' Daemon side (#792), over the socket with real git checkouts and a fake `gh`:
 * an isolated workspace's open pull request lands on the Thread that owns it, not on its shared
 * child; draft, merge, and close follow on the next refresh; a failed read keeps the last-known
 * state; and a round that changes nothing records nothing.
 *
 * When it reads (#798): a Thread's turn end, and its `gh pr` or `git push`, refresh at once; a
 * burst of them reads each repository once; `pull-requests.refresh` refreshes on demand; and the
 * watch's adaptive cadence slows for a quiet pull request and stops for a merged or long-closed one.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The fake gh reads its replies from files the test writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { PullRequestsRefresh } from "../src/pullRequests/operations.ts";
import { statePaths } from "../src/paths.ts";
import { ghReader } from "../src/pullRequests/github.ts";
import { makeCli } from "./cliInProcess.ts";
import { gitIn, piTurn, setupDelegate, single } from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";

/**
 * A fake `gh` on a directory of its own: `gh api --hostname <host> <path>` prints the file the test
 * wrote for that path, and fails as GitHub would without one. While `fail` holds a line, every call
 * fails with it, as an offline or logged-out `gh` does. While `hold` is on, a call waits, as a slow
 * GitHub keeps one in flight.
 */
const fakeGh = Effect.gen(function* () {
  const dir = yield* tempStateDir;
  const gh = NodePath.join(dir, "gh");
  const keyOf = (path: string) => path.replace(/[/?=&]/g, "_");
  NodeFS.writeFileSync(
    gh,
    [
      "#!/bin/sh",
      `echo "$@" >> "${dir}/calls"`,
      `while [ -e "${dir}/hold" ]; do sleep 0.02; done`,
      `if [ -e "${dir}/fail" ]; then cat "${dir}/fail" >&2; exit 1; fi`,
      // The path is the last argument, after the flags.
      "for path; do :; done",
      `key=$(printf '%s' "$path" | tr '/?=&' '____')`,
      `if [ ! -e "${dir}/reply-$key" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi`,
      `cat "${dir}/reply-$key"`,
    ].join("\n"),
    { mode: 0o755 },
  );
  return {
    reader: ghReader({ gh }),
    reply: (path: string, body: unknown) =>
      NodeFS.writeFileSync(NodePath.join(dir, `reply-${keyOf(path)}`), JSON.stringify(body)),
    /** The open list, as `gh api --paginate --slurp` prints it: one array per page. */
    replyOpen: (pulls: ReadonlyArray<unknown>) =>
      NodeFS.writeFileSync(
        NodePath.join(dir, `reply-${keyOf(OPEN_LIST)}`),
        JSON.stringify([pulls.slice(0, 2), pulls.slice(2)]),
      ),
    fail: (line: string | null) =>
      line === null
        ? NodeFS.rmSync(NodePath.join(dir, "fail"), { force: true })
        : NodeFS.writeFileSync(NodePath.join(dir, "fail"), `${line}\n`),
    hold: (on: boolean) =>
      on
        ? NodeFS.writeFileSync(NodePath.join(dir, "hold"), "")
        : NodeFS.rmSync(NodePath.join(dir, "hold"), { force: true }),
    calls: () => {
      const file = NodePath.join(dir, "calls");
      return NodeFS.existsSync(file)
        ? NodeFS.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
        : [];
    },
  };
});

const OPEN_LIST = "repos/acme/widgets/pulls?state=open&per_page=100";

const pull = (
  number: number,
  fields: {
    readonly ref?: string;
    readonly headRepo?: string;
    readonly state?: "open" | "closed";
    readonly draft?: boolean;
    readonly mergedAt?: string | null;
    readonly closedAt?: string | null;
    readonly updatedAt?: string;
  } = {},
) => ({
  number,
  html_url: `https://github.com/acme/widgets/pull/${number}`,
  state: fields.state ?? "open",
  draft: fields.draft ?? false,
  merged_at: fields.mergedAt ?? null,
  closed_at: fields.closedAt ?? fields.mergedAt ?? null,
  ...(fields.updatedAt === undefined ? {} : { updated_at: fields.updatedAt }),
  head: { ref: fields.ref ?? "worker", repo: { full_name: fields.headRepo ?? "acme/widgets" } },
  base: { repo: { full_name: "acme/widgets" } },
});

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

/** alpha with a github.com origin, an isolated `worker` and its shared child `helper`. */
const setup = Effect.gen(function* () {
  const gh = yield* fakeGh;
  const fixture = yield* setupDelegate({ git: true, github: gh.reader });
  const alpha = NodePath.join(fixture.world.root, "alpha");
  gitIn(alpha, "remote", "add", "origin", "git@github.com:acme/widgets.git");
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
  // The watch's first round, at start, read nothing: gh had no reply yet.
  yield* fixture.world.drain();
  /** Refreshes the worker's workspace now, as `regent pr refresh worker` does, and waits for it. */
  const refresh = Effect.gen(function* () {
    yield* fixture.world.dispatch(PullRequestsRefresh, {}, worker.thread.id);
    yield* fixture.world.drain();
  });
  /** Moves the clock on, and runs the watch rounds that come due. */
  const after = (duration: Duration.Input) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(duration);
      yield* fixture.world.drain();
    });
  const pullRequestsOf = (ref: string) =>
    fixture.regent.show(ref).pipe(Effect.map((detail) => detail.pullRequests));
  /** How many times the watch or a refresh read the repository's open list. */
  const listReads = () => gh.calls().filter((call) => call.includes("state=open")).length;
  return {
    gh,
    fixture,
    worker: worker.thread,
    helper: helper.thread,
    workerProcess,
    helperProcess,
    refresh,
    after,
    pullRequestsOf,
    listReads,
  };
});

describe("pull request badges", () => {
  it.effect(
    "an open pull request lands on the workspace's owner, and follows draft, merge, and close",
    () =>
      Effect.gen(function* () {
        const { gh, worker, helper, refresh, pullRequestsOf } = yield* setup;
        gh.replyOpen([
          pull(7),
          // Same branch name, other fork: not this workspace's head.
          pull(8, { headRepo: "someone/widgets" }),
          pull(9, { ref: "other" }),
        ]);
        yield* refresh;
        expect(yield* pullRequestsOf("worker")).toEqual([
          {
            repo: "acme/widgets",
            number: 7,
            state: "open",
            url: "https://github.com/acme/widgets/pull/7",
          },
        ]);
        expect(yield* pullRequestsOf("helper")).toBeUndefined();
        expect(helper.parent).toBe(worker.id);

        gh.replyOpen([pull(7, { draft: true })]);
        yield* refresh;
        expect((yield* pullRequestsOf("worker"))?.[0]?.state).toBe("draft");

        // Gone from the open list: rechecked by number.
        gh.replyOpen([]);
        gh.reply(
          "repos/acme/widgets/pulls/7",
          pull(7, { state: "closed", mergedAt: "2026-12-08T00:00:00Z" }),
        );
        yield* refresh;
        expect((yield* pullRequestsOf("worker"))?.[0]?.state).toBe("merged");
        expect(gh.calls().filter((call) => call.endsWith("pulls/7"))).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("a closed pull request shows closed", () =>
    Effect.gen(function* () {
      const { gh, refresh, pullRequestsOf } = yield* setup;
      gh.replyOpen([pull(7)]);
      yield* refresh;
      gh.replyOpen([]);
      gh.reply("repos/acme/widgets/pulls/7", pull(7, { state: "closed" }));
      yield* refresh;
      expect((yield* pullRequestsOf("worker"))?.[0]?.state).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("a failed read keeps the last-known state, and nothing prompts", () =>
    Effect.gen(function* () {
      const { gh, refresh, pullRequestsOf } = yield* setup;
      gh.replyOpen([pull(7)]);
      yield* refresh;
      gh.fail("error connecting to api.github.com");
      yield* refresh;
      gh.fail("To get started with GitHub CLI, please run:  gh auth login");
      yield* refresh;
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "open" }]);
      // Back online, the next refresh reads again: a failure was never cached.
      gh.fail(null);
      gh.replyOpen([pull(7, { draft: true })]);
      yield* refresh;
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "draft" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("a round that changes nothing a badge shows records nothing", () =>
    Effect.gen(function* () {
      const { gh, fixture, worker, refresh, listReads } = yield* setup;
      const before = listReads();
      gh.replyOpen([pull(7)]);
      yield* refresh;
      expect(syncedEvents(fixture.world.stateDir, worker.id)).toBe(1);
      // A field no badge shows changed: not a change.
      gh.replyOpen([{ ...pull(7), title: "Renamed", updated_at: "later" }]);
      yield* refresh;
      yield* refresh;
      expect(syncedEvents(fixture.world.stateDir, worker.id)).toBe(1);
      // One list call per round for the repository, however many rounds ran.
      expect(listReads() - before).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect("a pull request opened in a Thread's turn shows when the turn ends", () =>
    Effect.gen(function* () {
      const { gh, fixture, workerProcess, helperProcess, pullRequestsOf, listReads } = yield* setup;
      const before = listReads();
      gh.replyOpen([pull(7)]);
      // No clock moves: the turn's end reads it, not the watch's timer.
      yield* piTurn(workerProcess, "Opened #7.");
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "open" }]);
      expect(listReads() - before).toBe(1);
      // A shared child's turn end refreshes the workspace it works in, past the read cache.
      gh.replyOpen([pull(7, { draft: true })]);
      yield* piTurn(helperProcess, "Marked it draft.");
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "draft" }]);
      expect(listReads() - before).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("a gh pr or git push tool call refreshes at once, mid-turn", () =>
    Effect.gen(function* () {
      const { gh, fixture, workerProcess, pullRequestsOf, listReads } = yield* setup;
      yield* workerProcess.startTurn;
      const before = listReads();
      const call = (summary: string) =>
        Effect.gen(function* () {
          yield* workerProcess.activity({ kind: "tool-started", tool: "bash", summary });
          yield* workerProcess.activity({ kind: "tool-ended", tool: "bash", isError: false });
          yield* workerProcess.handled;
          yield* fixture.world.drain();
        });
      yield* call(JSON.stringify({ command: "git status" }));
      expect(listReads() - before).toBe(0);
      gh.replyOpen([pull(7)]);
      yield* call(JSON.stringify({ command: "gh pr create --fill" }));
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "open" }]);
      gh.replyOpen([pull(7, { draft: true })]);
      yield* call(JSON.stringify({ command: "cd ~/wt/x && git push -u origin worker" }));
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "draft" }]);
      expect(listReads() - before).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("a burst of refreshes reads the repository once", () =>
    Effect.gen(function* () {
      const { gh, fixture, worker, workerProcess, helperProcess, pullRequestsOf, listReads } =
        yield* setup;
      // The watch's next round holds the queue with a read in flight while the burst arrives.
      gh.hold(true);
      const before = listReads();
      yield* TestClock.adjust("5 minutes");
      yield* waitOutsideDaemon("the fake gh starts the watch's read", () => listReads() > before);
      gh.replyOpen([pull(7)]);
      yield* piTurn(workerProcess, "Opened #7.");
      yield* piTurn(helperProcess, "Looked at it.");
      yield* fixture.world.dispatch(PullRequestsRefresh, {}, worker.id);
      yield* fixture.world.dispatch(PullRequestsRefresh, {});
      gh.hold(false);
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "open" }]);
      // The watch's read, then one for the whole burst.
      expect(listReads() - before).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a refresh names the workspaces it refreshes: a shared child's owner, or a project's",
    () =>
      Effect.gen(function* () {
        const { fixture, worker, helper } = yield* setup;
        const owner = [{ threadId: worker.id, name: "worker" }];
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, {}, helper.id)).toEqual({
          workspaces: owner,
        });
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, {})).toEqual({
          workspaces: owner,
        });
        // The TUI's R, in one project: that project's workspaces only.
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, { project: "alpha" })).toEqual({
          workspaces: owner,
        });
        expect(yield* fixture.world.dispatch(PullRequestsRefresh, { project: "beta" })).toEqual({
          workspaces: [],
        });
      }).pipe(Effect.scoped),
  );

  it.effect("regent pr refresh refreshes a Thread's workspace, or every one, at once", () =>
    Effect.gen(function* () {
      const { gh, fixture, pullRequestsOf, listReads } = yield* setup;
      const { run } = makeCli(fixture.world);
      const at = { cwd: fixture.alpha };
      const before = listReads();
      gh.replyOpen([pull(7)]);
      expect(yield* run(["pr", "refresh", "helper"], at)).toEqual({
        code: 0,
        stdout: "Refreshing the pull requests of worker's workspace.\n",
        stderr: "",
      });
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "open" }]);
      gh.replyOpen([pull(7, { draft: true })]);
      expect((yield* run(["pr", "refresh"], at)).code).toBe(0);
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toMatchObject([{ number: 7, state: "draft" }]);
      expect(listReads() - before).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("the cadence reads a quiet open pull request every five minutes, not each minute", () =>
    Effect.gen(function* () {
      const { gh, refresh, after, listReads } = yield* setup;
      const now = yield* Clock.currentTimeMillis;
      const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
      gh.replyOpen([pull(7, { updatedAt: iso(now) })]);
      yield* refresh;
      // Changed just now: read each minute.
      let before = listReads();
      yield* after("1 minute");
      expect(listReads() - before).toBe(1);
      // Quiet for half an hour: each minute's round passes it by until five have gone.
      gh.replyOpen([pull(7, { updatedAt: iso(now - 31 * 60 * 1000) })]);
      yield* after("1 minute");
      before = listReads();
      for (let minute = 1; minute < 5; minute++) yield* after("1 minute");
      expect(listReads() - before).toBe(0);
      yield* after("1 minute");
      expect(listReads() - before).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("the cadence stops at a merge, and a day after a close", () =>
    Effect.gen(function* () {
      const { gh, refresh, after, pullRequestsOf, listReads } = yield* setup;
      gh.replyOpen([pull(7)]);
      yield* refresh;
      // Closed: read every fifteen minutes, in case it reopens.
      const closedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      gh.replyOpen([]);
      gh.reply("repos/acme/widgets/pulls/7", pull(7, { state: "closed", closedAt }));
      yield* refresh;
      expect((yield* pullRequestsOf("worker"))?.[0]?.state).toBe("closed");
      let before = listReads();
      yield* after("14 minutes");
      expect(listReads() - before).toBe(0);
      yield* after("1 minute");
      expect(listReads() - before).toBe(1);
      // A day on, no more.
      yield* after("24 hours");
      before = listReads();
      yield* after("15 minutes");
      yield* after("1 hour");
      expect(listReads() - before).toBe(0);
      // Reopened and merged: a merged one is never read again, though a refresh still reads it.
      gh.replyOpen([pull(7)]);
      yield* refresh;
      gh.replyOpen([]);
      gh.reply(
        "repos/acme/widgets/pulls/7",
        pull(7, { state: "closed", mergedAt: "2026-12-08T00:00:00Z" }),
      );
      yield* refresh;
      expect((yield* pullRequestsOf("worker"))?.[0]?.state).toBe("merged");
      before = listReads();
      yield* after("1 hour");
      yield* after("1 day");
      expect(listReads() - before).toBe(0);
    }).pipe(Effect.scoped),
  );
});
