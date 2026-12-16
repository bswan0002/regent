/**
 * A workspace whose branch can have pull requests: a fake `gh` that answers as GitHub's API does and
 * never reaches the network, over real git checkouts.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The fake gh reads its state from a file the test writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { ghRunner } from "../src/pullRequests/github.ts";
import { PullRequestsRefresh } from "../src/pullRequests/operations.ts";
import { type CreateFixtureOptions, gitIn, setupCreate, single } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";

/** An instant as GitHub writes it. */
export const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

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

/** The fake `gh` as a program: it reads its answers from `stateFile` and logs to `callsFile`. */
const ghScript = (stateFile: string, callsFile: string) =>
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
// One pull request by number, as REST's repos/O/N/pulls/NUM answers it.
const one = /^repos\\/([^/]+)\\/([^/]+)\\/pulls\\/(\\d+)$/.exec(rest[0]);
if (one) {
  const repo = one[1] + "/" + one[2];
  const pull = state.pulls.find(
    (pull) =>
      (pull.host ?? "github.com") === host &&
      (pull.repo ?? "acme/widgets") === repo &&
      pull.number === Number(one[3]),
  );
  if (!pull) answer(404, { message: "Not Found" });
  const headRepo = pull.headRepo ?? repo;
  const merged = (pull.state ?? "OPEN") === "MERGED";
  answer(200, {
    number: pull.number,
    title: "Pull " + pull.number,
    html_url: "https://" + host + "/" + repo + "/pull/" + pull.number,
    state: (pull.state ?? "OPEN") === "OPEN" ? "open" : "closed",
    draft: pull.isDraft ?? false,
    merged_at: merged ? (pull.mergedAt ?? null) : null,
    closed_at: pull.closedAt ?? pull.mergedAt ?? null,
    updated_at: pull.updatedAt ?? "2026-01-01T00:00:00Z",
    base: { ref: "main", repo: { full_name: repo } },
    head: {
      ref: pull.head ?? "worker",
      repo: { name: headRepo.split("/")[1], full_name: headRepo, owner: { login: headRepo.split("/")[0] } },
    },
  });
}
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
`;

/**
 * A fake `gh`: `gh api --hostname H --include graphql` answers t3code's `PullRequestsByHead` query
 * from the pull requests the test lists, filtered by host, repository, head, and the states the
 * query asks for, newest first; `gh api ... repos/O/N/pulls/NUM` answers one by number, or 404;
 * `gh auth status --hostname H` succeeds for the hosts it lists. It prints the status line and headers before the body, as `--include` does, and logs each call.
 */
export const fakeGh = Effect.gen(function* () {
  const dir = yield* tempStateDir;
  const gh = NodePath.join(dir, "gh");
  const stateFile = NodePath.join(dir, "state.json");
  const callsFile = NodePath.join(dir, "calls");
  NodeFS.writeFileSync(gh, ghScript(stateFile, callsFile), { mode: 0o755 });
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

/**
 * alpha with an `origin` remote, an isolated `worker` and its shared child `helper`. `pulls` are on
 * GitHub before the worker's workspace is made.
 */
export const setupPullRequests = (
  options: {
    readonly remote?: string;
    readonly state?: (now: number) => FakeState;
    /** A `gh` that outlives this daemon; its own otherwise. */
    readonly gh?: Effect.Success<typeof fakeGh>;
    /** The worker's role; the default one otherwise. */
    readonly role?: string;
    /** The rest of the daemon's setup. */
    readonly create?: Omit<CreateFixtureOptions, "git" | "github">;
  } = {},
) =>
  Effect.gen(function* () {
    const gh = options.gh ?? (yield* fakeGh);
    const startedAt = yield* Clock.currentTimeMillis;
    if (options.state !== undefined) gh.set(options.state(startedAt));
    const fixture = yield* setupCreate({
      ...options.create,
      git: true,
      github: gh.runner,
    });
    const alpha = NodePath.join(fixture.world.root, "alpha");
    gitIn(alpha, "remote", "add", "origin", options.remote ?? "git@github.com:acme/widgets.git");
    const worker = single(
      yield* fixture.world.dispatch("thread.create", {
        project: "alpha",
        task: "Open a pull request.",
        isolation: "isolated",
        name: "worker",
        ...(options.role === undefined ? {} : { role: options.role }),
      }),
    );
    yield* fixture.regent.settled(worker.thread.id);
    const helper = single(
      yield* fixture.world.dispatch(
        "thread.create",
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
