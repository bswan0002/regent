/**
 * Pull request badges' Daemon side (#792), over the socket with real git checkouts and a fake `gh`:
 * an isolated workspace's open pull request lands on the Thread that owns it, not on its shared
 * child; draft, merge, and close follow on the next refresh; a failed read keeps the last-known
 * state; and a round that changes nothing records nothing.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The fake gh reads its replies from files the test writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { statePaths } from "../src/paths.ts";
import { ghReader } from "../src/pullRequests/github.ts";
import { gitIn, setupDelegate, single } from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";

/**
 * A fake `gh` on a directory of its own: `gh api --hostname <host> <path>` prints the file the test
 * wrote for that path, and fails as GitHub would without one. While `fail` holds a line, every call
 * fails with it, as an offline or logged-out `gh` does.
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
  } = {},
) => ({
  number,
  html_url: `https://github.com/acme/widgets/pull/${number}`,
  state: fields.state ?? "open",
  draft: fields.draft ?? false,
  merged_at: fields.mergedAt ?? null,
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
  /** Runs the next refresh: past the watch's interval and the read cache's. */
  const refresh = Effect.gen(function* () {
    yield* TestClock.adjust("61 seconds");
    yield* fixture.world.drain();
  });
  const pullRequestsOf = (ref: string) =>
    fixture.regent.show(ref).pipe(Effect.map((detail) => detail.pullRequests));
  return { gh, fixture, worker: worker.thread, helper: helper.thread, refresh, pullRequestsOf };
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
      const { gh, fixture, worker, refresh } = yield* setup;
      gh.replyOpen([pull(7)]);
      yield* refresh;
      expect(syncedEvents(fixture.world.stateDir, worker.id)).toBe(1);
      // A field no badge shows changed: not a change.
      gh.replyOpen([{ ...pull(7), title: "Renamed", updated_at: "later" }]);
      yield* refresh;
      yield* refresh;
      expect(syncedEvents(fixture.world.stateDir, worker.id)).toBe(1);
      // One list call per round for the repository, however many rounds ran.
      expect(gh.calls().filter((call) => call.includes("state=open"))).toHaveLength(3);
    }).pipe(Effect.scoped),
  );
});
