/**
 * Pull request association (#792) as pure functions: remotes read as GitHub repositories, URLs
 * checked before they are linked, a pull request matched by its verified head repository and ref,
 * and what one refresh keeps when a read fails. The cadence (#798): how often each state is read,
 * and which tool calls refresh at once.
 */
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  ACTIVE_INTERVAL_MS,
  CLOSED_INTERVAL_MS,
  type GitHubPull,
  type HeadIdentity,
  intervalOf,
  isDue,
  isPullRequestUrl,
  matchesOf,
  QUIET_INTERVAL_MS,
  ranPullRequestCommand,
  type ReadResult,
  refreshed,
  repoOfRemote,
  semanticallyEqual,
  type StoredPullRequest,
  toRecheck,
} from "../src/pullRequests/pullRequests.ts";

const gh = (repo: string) => ({ host: "github.com", repo });

const pull = (
  number: number,
  fields: Partial<{
    ref: string;
    headRepo: string | null;
    base: string;
    state: string;
    draft: boolean;
    merged: boolean;
  }> = {},
): GitHubPull => {
  const base = fields.base ?? "acme/api";
  return {
    number,
    html_url: `https://github.com/${base}/pull/${number}`,
    state: fields.state ?? "open",
    draft: fields.draft ?? false,
    merged_at: fields.merged === true ? "2026-12-08T00:00:00Z" : null,
    head: {
      ref: fields.ref ?? "worker",
      repo: fields.headRepo === null ? null : { full_name: fields.headRepo ?? base },
    },
    base: { repo: { full_name: base } },
  };
};

const stored = (number: number, state: StoredPullRequest["state"], repo = "acme/api") => ({
  host: "github.com",
  repo,
  number,
  state,
  url: `https://github.com/${repo}/pull/${number}`,
});

const identity = (repo = "acme/api", ref = "worker"): HeadIdentity => ({
  base: gh(repo),
  headRepo: repo,
  headRef: ref,
});

const ok = <A>(value: A): ReadResult<A> => ({ ok: true, value });
const failed: ReadResult<never> = { ok: false, reason: "gh: not logged in" };

describe("repoOfRemote", () => {
  it("reads github.com remotes in https, scp, and ssh form", () => {
    for (const url of [
      "https://github.com/acme/api.git",
      "https://github.com/acme/api",
      "https://token@github.com/acme/api.git",
      "git@github.com:acme/api.git",
      "ssh://git@github.com/acme/api",
    ]) {
      expect(repoOfRemote(url)).toEqual(gh("acme/api"));
    }
  });

  it("reads no other host", () => {
    expect(repoOfRemote("git@gitlab.com:acme/api.git")).toBeUndefined();
    expect(repoOfRemote("https://github.example.com/acme/api")).toBeUndefined();
    expect(repoOfRemote("/local/path/api")).toBeUndefined();
  });
});

describe("isPullRequestUrl", () => {
  it("takes only an https github.com pull request URL", () => {
    expect(isPullRequestUrl("https://github.com/acme/api/pull/7")).toBe(true);
    expect(isPullRequestUrl("http://github.com/acme/api/pull/7")).toBe(false);
    expect(isPullRequestUrl("https://github.com.evil.test/acme/api/pull/7")).toBe(false);
    expect(isPullRequestUrl("https://github.com/acme/api/issues/7")).toBe(false);
    expect(isPullRequestUrl("https://github.com/acme/api/pull/7?x=\u0007")).toBe(false);
    expect(isPullRequestUrl("https://user@github.com/acme/api/pull/7")).toBe(false);
    expect(isPullRequestUrl("not a url")).toBe(false);
    // What is checked is what is linked: a parser's cleanup doesn't pass a control character.
    expect(isPullRequestUrl("https://github.com/acme/api/pull/7\u0007")).toBe(false);
    expect(isPullRequestUrl(" https://github.com/acme/api/pull/7")).toBe(false);
  });
});

describe("matchesOf", () => {
  it("matches a pull request by its verified head repository and head ref", () => {
    const open = [
      pull(1),
      pull(2, { ref: "other" }),
      pull(3, { headRepo: "fork/api" }),
      pull(4, { headRepo: null }),
      pull(5, { headRepo: "ACME/Api" }),
    ];
    expect(matchesOf(identity(), open).map((each) => each.number)).toEqual([1, 5]);
    // A fork's head: the base repository is upstream's, the head the fork's.
    expect(
      matchesOf({ base: gh("acme/api"), headRepo: "fork/api", headRef: "worker" }, open).map(
        (each) => each.number,
      ),
    ).toEqual([3]);
  });
});

describe("refreshed", () => {
  it("keeps each repo's pull requests apart in a multi-repo workspace", () => {
    const lists = new Map([
      ["acme/api", ok([pull(7)])],
      ["acme/web", ok([pull(7, { base: "acme/web" })])],
    ]);
    const after = refreshed({
      stored: [],
      identities: [identity("acme/api"), identity("acme/web")],
      openLists: (base) => lists.get(base.repo),
      rechecked: () => undefined,
    });
    expect(after.map((each) => `${each.repo}#${each.number}`)).toEqual([
      "acme/api#7",
      "acme/web#7",
    ]);
  });

  it("rechecks a stored open pull request missing from a list it read, and keeps it when a read fails", () => {
    const before = [stored(7, "open")];
    const empty = () => ok([] as ReadonlyArray<GitHubPull>);
    expect(toRecheck(before, empty)).toEqual(before);
    expect(
      refreshed({
        stored: before,
        identities: [identity()],
        openLists: empty,
        rechecked: () => ok(pull(7, { state: "closed", merged: true })),
      }),
    ).toEqual([stored(7, "merged")]);
    // The recheck failed: last known.
    expect(
      refreshed({
        stored: before,
        identities: [identity()],
        openLists: empty,
        rechecked: () => failed,
      }),
    ).toEqual(before);
    // The list failed: last known, and nothing is rechecked.
    expect(toRecheck(before, () => failed)).toEqual([]);
    expect(
      refreshed({
        stored: before,
        identities: [identity()],
        openLists: () => failed,
        rechecked: () => undefined,
      }),
    ).toEqual(before);
  });

  it("drops a stored pull request a successful read shows on another head than the verified one", () => {
    const run = (ref: string) =>
      refreshed({
        stored: [stored(7, "open")],
        identities: [identity("acme/api", ref)],
        openLists: () => ok([pull(7, { draft: true })]),
        rechecked: () => undefined,
      });
    expect(run("worker")).toEqual([stored(7, "draft")]);
    expect(run("renamed")).toEqual([]);
    // Unverified, nothing contradicts it: last known.
    expect(
      refreshed({
        stored: [stored(7, "open")],
        identities: [],
        openLists: () => ok([pull(7)]),
        rechecked: () => undefined,
      }),
    ).toEqual([stored(7, "open")]);
  });

  it("leaves a merged pull request as it is, and finds no old one by branch", () => {
    const after = refreshed({
      stored: [stored(3, "merged")],
      identities: [identity()],
      openLists: () => ok([]),
      rechecked: () => undefined,
    });
    expect(after).toEqual([stored(3, "merged")]);
  });
});

describe("semanticallyEqual", () => {
  it("compares state, number, and URL, in any order", () => {
    const a = [stored(1, "open"), stored(2, "draft", "acme/web")];
    expect(semanticallyEqual(a, [...a].reverse())).toBe(true);
    expect(semanticallyEqual(a, [stored(1, "draft"), a[1]!])).toBe(false);
    expect(semanticallyEqual(a, [a[0]!])).toBe(false);
    expect(
      semanticallyEqual(a, [{ ...a[0]!, url: "https://github.com/acme/api/pull/9" }, a[1]!]),
    ).toBe(false);
  });
});

describe("the cadence", () => {
  const NOW = Date.parse("2026-12-08T12:00:00Z");
  const minutes = (count: number) => count * 60 * 1000;
  const at = (state: StoredPullRequest["state"], closedAt?: string | null) => ({
    ...stored(7, state),
    ...(closedAt === undefined ? {} : { closedAt }),
  });

  it("reads an open pull request each minute until it is quiet for half an hour", () => {
    expect(intervalOf(at("open"), NOW - minutes(29), NOW)).toBe(ACTIVE_INTERVAL_MS);
    expect(intervalOf(at("draft"), NOW - minutes(30), NOW)).toBe(QUIET_INTERVAL_MS);
    // Unknown until a read says, as after a restart: recent.
    expect(intervalOf(at("open"), undefined, NOW)).toBe(ACTIVE_INTERVAL_MS);
  });

  it("reads a closed one every fifteen minutes for a day, and a merged one never", () => {
    const closed = (ago: number) =>
      at("closed", DateTime.formatIso(DateTime.makeUnsafe(NOW - ago)));
    expect(intervalOf(closed(minutes(10)), undefined, NOW)).toBe(CLOSED_INTERVAL_MS);
    expect(intervalOf(closed(minutes(24 * 60)), undefined, NOW)).toBeUndefined();
    // Without a close time: old enough to stop.
    expect(intervalOf(at("closed"), undefined, NOW)).toBeUndefined();
    expect(intervalOf(at("merged"), undefined, NOW)).toBeUndefined();
  });

  it("is due once the shortest interval asked for has passed since the last read", () => {
    const due = (intervals: ReadonlyArray<number | undefined>, lastReadAt?: number) =>
      isDue({ intervals, lastReadAt, now: NOW });
    expect(due([QUIET_INTERVAL_MS, ACTIVE_INTERVAL_MS], NOW - minutes(1))).toBe(true);
    expect(due([QUIET_INTERVAL_MS, undefined], NOW - minutes(4))).toBe(false);
    expect(due([QUIET_INTERVAL_MS])).toBe(true);
    expect(due([undefined, undefined])).toBe(false);
  });
});

describe("ranPullRequestCommand", () => {
  it("knows gh pr and git push in a shell tool's command, as each harness reports it", () => {
    const json = (command: string) => JSON.stringify({ command });
    expect(ranPullRequestCommand("Bash", json("gh pr create --fill"))).toBe(true);
    expect(ranPullRequestCommand("bash", json("vp check && git push -u origin x"))).toBe(true);
    expect(ranPullRequestCommand("Bash", json("cd a\ngit -C b push"))).toBe(true);
    expect(ranPullRequestCommand("command", "/bin/zsh -lc 'gh pr merge 7 --squash'")).toBe(true);
    expect(ranPullRequestCommand("Bash", json("/opt/homebrew/bin/gh pr view 7"))).toBe(true);
    expect(ranPullRequestCommand("Bash", json("git status"))).toBe(false);
    expect(ranPullRequestCommand("Bash", json("git pushd"))).toBe(false);
    expect(ranPullRequestCommand("Bash", json("ugh pr"))).toBe(false);
    // Not a shell: a file that mentions it ran nothing.
    expect(ranPullRequestCommand("Write", json("gh pr create"))).toBe(false);
  });
});
