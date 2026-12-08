/**
 * Reading GitHub for pull request badges (#792): `gh api`, non-interactive, through a short-lived
 * read cache.
 *
 * The Daemon reads each base repository's open pull requests in one call, however many workspaces
 * target it, and a stored pull request missing from that list by number. `gh` brings the user's
 * own login and host settings; `GH_PROMPT_DISABLED` keeps it from ever asking, so a missing login
 * is a failed read, not a prompt.
 *
 * Prior art: t3code's `PullRequestReadCache` (`apps/server/src/pullRequest/PullRequestReadCache.ts`,
 * lines 117-136, commit 73c1866) keeps successful reads for 60 seconds and a failed one not at all
 * (`timeToLive` is zero for a failure), and shares one read among concurrent callers. regent's
 * cache does the same with `effect/Cache`, in memory only: the stored association and last-known
 * state, which outlive a restart, are the Daemon's database's (`PullRequestsModule.ts`).
 * Deviation: t3code reads GitHub over GraphQL with a token `gh` can supply; regent runs `gh api`
 * against REST, which needs nothing beyond `gh` and its login.
 */
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { run } from "../workspaces/git.ts";
import { GitHubPull, type ReadResult, type RepoId, repoKey } from "./pullRequests.ts";

/** How long a successful read is kept; a failed one is not kept. t3code's figure. */
const READ_TTL = Duration.seconds(60);
/** How long one `gh api` call may run. */
const GH_TIMEOUT_MS = 15_000;
/** Open pull requests per page: GitHub's largest, so a busy repository takes fewest calls. */
const PAGE = 100;

export interface GitHubReader {
  /** The base repository's open pull requests, drafts included, most recently updated first. */
  readonly openPulls: (base: RepoId) => Effect.Effect<ReadResult<ReadonlyArray<GitHubPull>>>;
  /** One pull request by number. */
  readonly pull: (base: RepoId, number: number) => Effect.Effect<ReadResult<GitHubPull>>;
}

export interface GhOptions {
  /** The `gh` to run. Tests put a fake on a path of their own. Defaults to `gh` on PATH. */
  readonly gh?: string;
  /** Extra environment, after the variables that keep `gh` from prompting. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Keeps `gh` from prompting, paging, colouring, or checking for its own updates. */
const NON_INTERACTIVE: Readonly<Record<string, string>> = {
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
  GH_SPINNER_DISABLED: "1",
  GH_PAGER: "cat",
  NO_COLOR: "1",
};

/** `--paginate --slurp`'s output: every page, each an array of pull requests. */
const decodePages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Array(GitHubPull))),
);
const decodePull = Schema.decodeUnknownEffect(Schema.fromJsonString(GitHubPull));

/** Why a read failed, in one line, from `gh`'s error or the decode's. */
const reasonOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300);

/** A reader that runs `gh api`. */
export const ghReader = (options: GhOptions = {}): GitHubReader => {
  const gh = options.gh ?? "gh";
  const env = { ...NON_INTERACTIVE, ...options.env };
  const api = (host: string, path: string, flags: ReadonlyArray<string> = []) =>
    run([gh, "api", "--hostname", host, ...flags, path], {
      cwd: "/",
      env,
      timeoutMs: GH_TIMEOUT_MS,
      label: `gh api ${path}`,
    }).pipe(Effect.map((result) => result.stdout));
  const read = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<ReadResult<A>> =>
    effect.pipe(
      Effect.map((value): ReadResult<A> => ({ ok: true, value })),
      Effect.catch((error) =>
        Effect.succeed<ReadResult<A>>({ ok: false, reason: reasonOf(error) }),
      ),
    );
  return {
    openPulls: (base) =>
      read(
        api(base.host, `repos/${base.repo}/pulls?state=open&per_page=${PAGE}`, [
          "--paginate",
          "--slurp",
        ]).pipe(
          Effect.flatMap(decodePages),
          Effect.map((pages) => pages.flat()),
        ),
      ),
    pull: (base, number) =>
      read(api(base.host, `repos/${base.repo}/pulls/${number}`).pipe(Effect.flatMap(decodePull))),
  };
};

/** A read through the cache, or with `fresh` past it: a refresh an event asked for (#798). */
export interface CachedReader {
  readonly openPulls: (
    base: RepoId,
    fresh: boolean,
  ) => Effect.Effect<ReadResult<ReadonlyArray<GitHubPull>>>;
  readonly pull: (
    base: RepoId,
    number: number,
    fresh: boolean,
  ) => Effect.Effect<ReadResult<GitHubPull>>;
}

/**
 * `reader` behind the read cache: each read by its repository and path, shared among concurrent
 * callers, kept for `READ_TTL` when it succeeded and dropped at once when it failed. A fresh read
 * drops what is kept first, so it asks GitHub, and the cache keeps its answer.
 */
export const cachedReader = Effect.fn("github.cachedReader")(function* (reader: GitHubReader) {
  const keep = (exit: Exit.Exit<ReadResult<unknown>>) =>
    Exit.isSuccess(exit) && exit.value.ok ? READ_TTL : Duration.zero;
  const lists = yield* Cache.makeWith((key: string) => reader.openPulls(repoOfKey(key)), {
    capacity: 256,
    timeToLive: keep,
  });
  const pulls = yield* Cache.makeWith(
    (key: string) => {
      const [repo, number] = key.split("#");
      return reader.pull(repoOfKey(repo!), Number(number));
    },
    { capacity: 1024, timeToLive: keep },
  );
  const get = <A>(cache: Cache.Cache<string, A>, key: string, fresh: boolean) =>
    fresh
      ? Effect.andThen(Cache.invalidate(cache, key), Cache.get(cache, key))
      : Cache.get(cache, key);
  return {
    openPulls: (base, fresh) => get(lists, repoKey(base), fresh),
    pull: (base, number, fresh) => get(pulls, `${repoKey(base)}#${number}`, fresh),
  } satisfies CachedReader;
});

const repoOfKey = (key: string): RepoId => {
  const slash = key.indexOf("/");
  return { host: key.slice(0, slash), repo: key.slice(slash + 1) };
};
