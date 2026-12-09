/**
 * Pull request badges' pure parts (#792, #807), ported from t3code: remotes read as GitHub hosts
 * and repositories, a pull request matched to a branch's head, a last-known result checked against
 * git, the cadence (`isDue`), the rechecks of branches with no pull request, the failure backoff, and
 * how GitHub's answers map to errors, with a host's rate-limit pause.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import {
  lastKnownApplies,
  matchesBranchHeadContext,
  prLookupFailureTtlMs,
} from "../src/pullRequests/branchPullRequest.ts";
import {
  type GhOutput,
  type GhRunError,
  type GitHubApi,
  isRateLimited,
  makeGitHubApi,
  type PullRequestRecord,
  retryAtFrom,
} from "../src/pullRequests/github.ts";
import { makeNoPullRequestRechecks } from "../src/pullRequests/noPullRequestRechecks.ts";
import {
  isDue,
  isPullRequestUrl,
  pullRequestPredatesThread,
  type StoredPullRequest,
} from "../src/pullRequests/pullRequests.ts";
import {
  gitHubApiHostForRemote,
  parsePullRequestUrl,
  pullRequestRepositoryKey,
  repositoryKeyFromRemote,
  resolveGitHubRepository,
} from "../src/pullRequests/remotes.ts";

const MINUTE = 60_000;
const EPOCH = "1970-01-01T00:00:00.000Z";

describe("remotes", () => {
  it("finds the GitHub host of a remote: github.com, an alias of it, or an Enterprise host", () => {
    expect(gitHubApiHostForRemote("git@github.com:acme/api.git")).toBe("github.com");
    expect(gitHubApiHostForRemote("https://github.com/acme/api")).toBe("github.com");
    expect(gitHubApiHostForRemote("git@github.com-work:acme/api.git")).toBe("github.com");
    expect(gitHubApiHostForRemote("git@github.acme.test:acme/api.git")).toBe("github.acme.test");
    expect(gitHubApiHostForRemote("https://acme.ghe.com/acme/api")).toBe("acme.ghe.com");
    // Not GitHub's by name: the lookup asks gh whether it has a login there.
    expect(gitHubApiHostForRemote("git@code.acme.test:acme/api.git")).toBeNull();
    expect(gitHubApiHostForRemote("/local/path/api")).toBeNull();
  });

  it("keys a repository the same from any remote form and from its pull request URL", () => {
    const key = "github.com/acme/api";
    for (const url of [
      "https://github.com/acme/api.git",
      "https://token@github.com/Acme/API",
      "git@github.com:acme/api.git",
      "ssh://git@github.com/acme/api",
    ])
      expect(repositoryKeyFromRemote(url)).toBe(key);
    expect(pullRequestRepositoryKey("https://github.com/acme/api/pull/7")).toBe(key);
    expect(parsePullRequestUrl("https://code.acme.test/acme/api/pull/7")).toEqual({
      host: "code.acme.test",
      owner: "acme",
      name: "api",
      number: 7,
    });
  });

  it("resolves the repository gh would act on: upstream before origin, unless a remote is marked", () => {
    const remotes = [
      "origin\tgit@github.com:me/api.git (fetch)",
      "origin\tgit@github.com:me/api.git (push)",
      "upstream\tgit@github.com:acme/api.git (fetch)",
    ].join("\n");
    expect(
      resolveGitHubRepository({ remotes, resolved: "", hostHint: undefined, defaultHost: "x" }),
    ).toEqual({ host: "github.com", locator: { host: "github.com", owner: "acme", name: "api" } });
    expect(
      resolveGitHubRepository({
        remotes,
        resolved: "remote.origin.gh-resolved base",
        hostHint: undefined,
        defaultHost: "x",
      }).locator,
    ).toEqual({ host: "github.com", owner: "me", name: "api" });
  });
});

describe("isPullRequestUrl", () => {
  it("takes an https pull request URL on a plain host, and nothing a link could hide in", () => {
    expect(isPullRequestUrl("https://github.com/acme/api/pull/7")).toBe(true);
    expect(isPullRequestUrl("https://code.acme.test/acme/api/pull/7")).toBe(true);
    expect(isPullRequestUrl("http://github.com/acme/api/pull/7")).toBe(false);
    expect(isPullRequestUrl("https://github.com/acme/api/issues/7")).toBe(false);
    expect(isPullRequestUrl("https://user@github.com/acme/api/pull/7")).toBe(false);
    expect(isPullRequestUrl("https://github.com/acme/api/pull/7?x=1")).toBe(false);
    expect(isPullRequestUrl("https://github.com/acme/api/pull/7\u0007")).toBe(false);
    expect(isPullRequestUrl(" https://github.com/acme/api/pull/7")).toBe(false);
    expect(isPullRequestUrl("not a url")).toBe(false);
  });
});

const record = (fields: Partial<PullRequestRecord> = {}): PullRequestRecord => ({
  number: 7,
  title: "Pull 7",
  url: "https://github.com/acme/api/pull/7",
  baseRefName: "main",
  headRefName: "worker",
  state: "open",
  isDraft: false,
  closedAt: null,
  mergedAt: null,
  updatedAt: "2026-12-08T00:00:00Z",
  isCrossRepository: false,
  headRepositoryNameWithOwner: "acme/api",
  headRepositoryOwnerLogin: "acme",
  ...fields,
});

describe("matchesBranchHeadContext", () => {
  const own = {
    headBranch: "worker",
    headRepositoryNameWithOwner: "acme/api",
    headRepositoryOwnerLogin: "acme",
    isCrossRepository: false,
  };

  it("takes the branch's own head, by ref, repository, and owner", () => {
    expect(matchesBranchHeadContext(record(), own)).toBe(true);
    expect(matchesBranchHeadContext(record({ headRepositoryNameWithOwner: "ACME/Api" }), own)).toBe(
      true,
    );
    expect(matchesBranchHeadContext(record({ headRefName: "other" }), own)).toBe(false);
  });

  it("refuses a fork's head of the same name", () => {
    const fork = record({
      isCrossRepository: true,
      headRepositoryNameWithOwner: "someone/api",
      headRepositoryOwnerLogin: "someone",
    });
    expect(matchesBranchHeadContext(fork, own)).toBe(false);
    // From the fork's checkout, it is the one.
    expect(
      matchesBranchHeadContext(fork, {
        headBranch: "worker",
        headRepositoryNameWithOwner: "someone/api",
        headRepositoryOwnerLogin: "someone",
        isCrossRepository: true,
      }),
    ).toBe(true);
    expect(
      matchesBranchHeadContext(record(), {
        headBranch: "worker",
        headRepositoryNameWithOwner: "someone/api",
        headRepositoryOwnerLogin: "someone",
        isCrossRepository: true,
      }),
    ).toBe(false);
  });
});

describe("lastKnownApplies", () => {
  const head = {
    upstreamRef: "origin/worker",
    headBranch: "worker",
    remoteName: "origin",
    headRemoteUrlKey: "github.com/acme/api",
  };

  it("reuses a last-known result only while git names the same head", () => {
    expect(lastKnownApplies(head, head)).toBe(true);
    expect(lastKnownApplies(head, { ...head, headBranch: "renamed" })).toBe(false);
    expect(lastKnownApplies(head, { ...head, headRemoteUrlKey: "github.com/me/api" })).toBe(false);
    // An unread remote URL is not a change.
    expect(lastKnownApplies(head, { ...head, headRemoteUrlKey: null })).toBe(true);
    expect(
      lastKnownApplies(
        { ...head, headRemoteUrlKey: null },
        { ...head, headRemoteUrlKey: null, remoteName: "fork" },
      ),
    ).toBe(false);
  });
});

const stored = (fields: Partial<StoredPullRequest> = {}): StoredPullRequest => ({
  checkout: "/w",
  host: "github.com",
  repo: "acme/api",
  number: 7,
  url: "https://github.com/acme/api/pull/7",
  title: "Pull 7",
  state: "open",
  updatedAt: EPOCH,
  closedAt: null,
  mergedAt: null,
  upstreamRef: null,
  headBranch: "worker",
  remoteName: null,
  headRemoteUrlKey: null,
  ...fields,
});

describe("isDue", () => {
  const due = (
    snapshot: StoredPullRequest,
    sinceLastMs: number | undefined,
    now: number,
    missing = false,
  ) =>
    isDue({
      snapshot,
      lastSyncedAt: sinceLastMs === undefined ? undefined : now - sinceLastMs,
      missing,
      now,
    });

  it("reads an active open pull request each sweep, a quiet one every five minutes", () => {
    expect(due(stored(), 0, 10 * MINUTE)).toBe(true);
    const quietAt = 31 * MINUTE;
    expect(due(stored(), 4 * MINUTE, quietAt)).toBe(false);
    expect(due(stored(), 5 * MINUTE, quietAt)).toBe(true);
    expect(due(stored({ state: "draft" }), 5 * MINUTE, quietAt)).toBe(true);
    // Since a restart, at once.
    expect(due(stored(), undefined, quietAt)).toBe(true);
  });

  it("reads a closed one every fifteen minutes until a day after its close, a merged one never", () => {
    const closed = stored({ state: "closed", closedAt: EPOCH });
    expect(due(closed, 14 * MINUTE, 60 * MINUTE)).toBe(false);
    expect(due(closed, 15 * MINUTE, 60 * MINUTE)).toBe(true);
    expect(due(closed, 15 * MINUTE, 24 * 60 * MINUTE)).toBe(false);
    const merged = stored({ state: "merged", mergedAt: EPOCH });
    expect(due(merged, undefined, MINUTE)).toBe(false);
    // A merge with no time cannot settle: slowly, until it has one.
    expect(due(stored({ state: "merged" }), 15 * MINUTE, MINUTE)).toBe(true);
  });

  it("reads a missing one every fifteen minutes", () => {
    expect(due(stored(), 14 * MINUTE, MINUTE, true)).toBe(false);
    expect(due(stored(), 15 * MINUTE, MINUTE, true)).toBe(true);
  });
});

describe("pullRequestPredatesThread", () => {
  it("refuses one merged or closed before the Thread was made, never an open one", () => {
    const at = Date.parse("2026-12-08T00:00:00Z");
    expect(
      pullRequestPredatesThread(stored({ state: "merged", mergedAt: "2026-12-07T00:00:00Z" }), at),
    ).toBe(true);
    expect(
      pullRequestPredatesThread(stored({ state: "closed", closedAt: "2026-12-07T00:00:00Z" }), at),
    ).toBe(true);
    expect(
      pullRequestPredatesThread(stored({ state: "merged", mergedAt: "2026-12-09T00:00:00Z" }), at),
    ).toBe(false);
    expect(pullRequestPredatesThread(stored({ closedAt: "2026-12-07T00:00:00Z" }), at)).toBe(false);
  });
});

describe("noPullRequestRechecks", () => {
  it("looks a branch up again after half an hour, later the longer it has been idle", () => {
    const rechecks = makeNoPullRequestRechecks();
    const branch = { key: "a", activityAtMs: 0 };
    expect(rechecks.select(0, [branch]).has("a")).toBe(true);
    expect(rechecks.select(29 * MINUTE, [branch]).has("a")).toBe(false);
    expect(rechecks.select(30 * MINUTE, [branch]).has("a")).toBe(true);
    // Idle twelve hours or more: a twelfth of the time it has been idle.
    const idle = makeNoPullRequestRechecks();
    const old = { key: "b", activityAtMs: 0 };
    const now = 12 * 60 * MINUTE;
    idle.select(now, [old]);
    expect(idle.select(now + 65 * MINUTE, [old]).has("b")).toBe(false);
    expect(idle.select(now + 66 * MINUTE, [old]).has("b")).toBe(true);
  });

  it("takes at most four a sweep, longest unread first, and every branch that had one", () => {
    const rechecks = makeNoPullRequestRechecks();
    const branches = ["a", "b", "c", "d", "e", "f"].map((key, at) => ({ key, activityAtMs: at }));
    // Most recently active first, among those never read.
    expect([...rechecks.select(0, branches)]).toEqual(["f", "e", "d", "c"]);
    expect([...rechecks.select(MINUTE, branches)]).toEqual(["b", "a"]);
    rechecks.record("a", MINUTE, true);
    expect([...rechecks.select(2 * MINUTE, branches)]).toEqual(["a"]);
  });
});

describe("the failure backoff", () => {
  it("caches a failed lookup from 20 seconds, doubling to 15 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(prLookupFailureTtlMs)).toEqual([
      20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 900_000, 900_000,
    ]);
  });
});

describe("rate limits", () => {
  it("knows a limit from its status, quota headers, body, or GraphQL errors", () => {
    expect(isRateLimited({ status: 429, headers: {} })).toBe(true);
    expect(isRateLimited({ status: 403, headers: { "x-ratelimit-remaining": "0" } })).toBe(true);
    expect(
      isRateLimited({ status: 403, headers: {}, body: "You have exceeded a secondary rate limit" }),
    ).toBe(true);
    expect(
      isRateLimited({ status: 200, headers: {}, graphqlErrors: [{ type: "RATE_LIMITED" }] }),
    ).toBe(true);
    // A proxy's 403 with only Retry-After is not GitHub's limit.
    expect(isRateLimited({ status: 403, headers: { "retry-after": "5" } })).toBe(false);
  });

  it("reads when to retry from Retry-After, else the quota's reset", () => {
    expect(retryAtFrom({ "retry-after": "30" }, 1_000)).toBe(31_000);
    expect(retryAtFrom({ "x-ratelimit-reset": "100" }, 1_000)).toBe(100_000);
    expect(retryAtFrom({}, 1_000)).toBeUndefined();
  });
});

/** A `gh` that answers every call with `next()`, and counts its calls. */
const scriptedGh = (next: () => Effect.Effect<GhOutput, GhRunError>) => {
  let calls = 0;
  return {
    runner: (_args: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        calls++;
        return next();
      }),
    calls: () => calls,
  };
};

const http = (status: number, body: unknown, headers: Record<string, string> = {}): GhOutput => ({
  exitCode: status < 300 ? 0 : 1,
  stdout: [
    `HTTP/2.0 ${status} X`,
    ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
    "",
    JSON.stringify(body),
  ].join("\r\n"),
  stderr: "",
});

/** A REST read of a repository's pull requests, as a list. */
const list = (api: GitHubApi, host: string) =>
  api.rest(host, "repos/acme/api/pulls").pipe(Effect.map((body) => body as ReadonlyArray<unknown>));

describe("GitHub errors", () => {
  const detailOf = (output: Effect.Effect<GhOutput, GhRunError>) =>
    Effect.gen(function* () {
      const api = yield* makeGitHubApi(scriptedGh(() => output).runner);
      const failure = yield* Effect.flip(list(api, "github.com"));
      return { reason: failure.reason, detail: failure.detail };
    });

  it.effect("tells a missing CLI, a missing login, and a refused token apart from a quota", () =>
    Effect.gen(function* () {
      expect(yield* detailOf(Effect.fail({ kind: "missing" }))).toEqual({
        reason: "missing-tool",
        detail:
          "No GitHub credential for regent's Daemon. Set GH_TOKEN, or install the GitHub CLI and run `gh auth login`.",
      });
      expect(
        yield* detailOf(
          Effect.succeed({
            exitCode: 4,
            stdout: "",
            stderr: "To get started with GitHub CLI, please run:  gh auth login",
          }),
        ),
      ).toEqual({
        reason: "unauthenticated",
        detail: "No GitHub credential for github.com: run `gh auth login --hostname github.com`.",
      });
      expect(yield* detailOf(Effect.succeed(http(401, { message: "Bad credentials" })))).toEqual({
        reason: "unauthenticated",
        detail: "GitHub is not authenticated. Run `gh auth login` (or set GH_TOKEN) and retry.",
      });
      expect(yield* detailOf(Effect.succeed(http(429, {})))).toEqual({
        reason: "rate-limited",
        detail: "GitHub API rate limit exceeded. Requests resume when the limit resets.",
      });
      expect(yield* detailOf(Effect.succeed(http(404, { message: "Not Found" })))).toEqual({
        reason: "not-found",
        detail: "Pull request not found. Check the PR number or URL and try again.",
      });
      expect(yield* detailOf(Effect.succeed(http(502, { message: "Bad Gateway" })))).toEqual({
        reason: "failed",
        detail: "GitHub returned an error: Bad Gateway",
      });
      expect(
        yield* detailOf(Effect.succeed({ exitCode: 1, stdout: "", stderr: "connection refused" })),
      ).toEqual({ reason: "failed", detail: "Could not reach GitHub at github.com." });
    }),
  );

  it.effect("pauses a rate-limited host until its limit resets, then asks again", () =>
    Effect.gen(function* () {
      let answer = http(403, {}, { "x-ratelimit-remaining": "0", "retry-after": "60" });
      const gh = scriptedGh(() => Effect.succeed(answer));
      const api = yield* makeGitHubApi(gh.runner);
      const read = list(api, "github.com");
      expect((yield* Effect.flip(read)).reason).toBe("rate-limited");
      answer = http(200, []);
      // Paused: refused without asking.
      yield* TestClock.adjust("59 seconds");
      expect((yield* Effect.flip(read)).reason).toBe("rate-limited");
      expect(gh.calls()).toBe(1);
      yield* TestClock.adjust("1 second");
      expect(yield* read).toEqual([]);
      expect(gh.calls()).toBe(2);
      // Another host was never paused.
      expect(yield* list(api, "code.acme.test")).toEqual([]);
    }),
  );

  it.effect("without a reset time, pauses for 30 seconds, doubling", () =>
    Effect.gen(function* () {
      const gh = scriptedGh(() => Effect.succeed(http(429, {})));
      const api = yield* makeGitHubApi(gh.runner);
      const read = list(api, "github.com");
      yield* Effect.flip(read);
      yield* TestClock.adjust("30 seconds");
      yield* Effect.flip(read);
      expect(gh.calls()).toBe(2);
      yield* TestClock.adjust("59 seconds");
      yield* Effect.flip(read);
      expect(gh.calls()).toBe(2);
      yield* TestClock.adjust("1 second");
      yield* Effect.flip(read);
      expect(gh.calls()).toBe(3);
    }),
  );
  it.effect("a late answer does not lift a pause another request set meanwhile", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const api = yield* makeGitHubApi(() =>
        Effect.suspend(() => {
          calls++;
          return calls === 1
            ? Deferred.await(release).pipe(Effect.as(http(200, [])))
            : Effect.succeed(http(429, {}, { "retry-after": "120" }));
        }),
      );
      const slow = yield* Effect.forkChild(list(api, "github.com"));
      yield* Effect.yieldNow;
      expect((yield* Effect.flip(list(api, "github.com"))).reason).toBe("rate-limited");
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(slow)).toEqual([]);
      // Still paused: refused without asking.
      expect((yield* Effect.flip(list(api, "github.com"))).reason).toBe("rate-limited");
      expect(calls).toBe(2);
    }),
  );

  it.effect("a malformed GraphQL answer is a failed read, not an empty list", () =>
    Effect.gen(function* () {
      const api = yield* makeGitHubApi(() =>
        Effect.succeed(http(200, { data: { repository: {} } })),
      );
      const failure = yield* Effect.flip(
        api.listByHead({
          locator: { host: "github.com", owner: "acme", name: "api" },
          headSelector: "worker",
          state: "all",
          limit: 100,
        }),
      );
      expect(failure.reason).toBe("failed");
    }),
  );
});
