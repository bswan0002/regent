/**
 * Reading GitHub for pull request badges (#792, #807): `gh api`, non-interactive, with t3code's
 * error mapping, rate-limit pauses, and head-branch lookups.
 *
 * Ported from t3code at commit 73c1866 (MIT, see THIRD_PARTY_NOTICES.md):
 * - `packages/source-control-github/src/server/GitHubSourceControlProvider.ts`: `listByHead` (REST
 *   `pulls?head=owner:ref` for an owner-qualified head, GraphQL `PullRequestsByHead` for a bare
 *   one), `restPullRequestNode`, `toPullRequestRecord`, `headBranchProbe`, and `fromGitHubApiError`'s
 *   messages.
 * - `packages/source-control-github/src/server/GitHubRequestPolicy.ts`: `isRateLimited`,
 *   `retryAtFrom`, and how an answer settles into rate-limited, unauthorized, not found, or failed.
 * - `packages/source-control-core/src/server/SourceControlRateLimit.ts`: a host paused until its
 *   limit resets, or for a fallback cooldown from 30 seconds doubling to 15 minutes.
 * - `packages/source-control-github/src/server/GitHubCredentials.ts`: the missing-CLI and
 *   not-signed-in messages, and `refineUnknownRemote`'s question whether `gh` knows a host,
 *   kept five minutes, or ten seconds when it does not.
 * - `apps/server/src/pullRequest/PullRequestService.ts` (`isProviderUnusable`): a missing CLI and a
 *   refused or absent login are "unavailable".
 *
 * Deviations (ADR-0022): regent calls GitHub through `gh api --include`, which answers with the
 * status line and headers t3code's own HTTP client reads, instead of fetching with a token `gh`
 * hands over. `GH_PROMPT_DISABLED` keeps `gh` from ever asking, so a missing login is a failed read,
 * not a prompt. Whether `gh` knows a host is asked, as in t3code, with `gh auth token --hostname`,
 * whose exit status alone is read.
 */
// @effect-diagnostics nodeBuiltinImport:off -- gh runs as a child process, as git does in workspaces/git.ts.
import * as NodeChildProcess from "node:child_process";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import type { GitHubRepositoryLocator } from "./remotes.ts";

/** How long one `gh` call may run: t3code's request deadline. */
const GH_TIMEOUT_MS = 30_000;
/** `gh` calls at once: GitHub's secondary limits penalize bursts (`GH_PROCESS_CONCURRENCY`). */
const GH_CONCURRENCY = 4;
const KNOWN_HOST_TTL = Duration.minutes(5);
const UNKNOWN_HOST_TTL = Duration.seconds(10);
const FALLBACK_COOLDOWN_MS = 30_000;
const MAX_FALLBACK_COOLDOWN_MS = 15 * 60 * 1000;
/** A full page: a head name forks reuse can fill one before the branch's own pull request. */
export const HEAD_PROBE_LIMIT = 100;

/** What `gh` printed and how it exited. */
export interface GhOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Why `gh` did not run to an exit. */
export type GhRunError =
  | { readonly kind: "missing" }
  | { readonly kind: "timeout" }
  | { readonly kind: "spawn"; readonly message: string };

/** Runs `gh` with `args`. Tests give the Daemon one that runs a fake `gh`. */
export type GhRunner = (args: ReadonlyArray<string>) => Effect.Effect<GhOutput, GhRunError>;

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
  // Never let gh print a token into a debug log.
  GH_DEBUG: "",
};

/**
 * `gh`'s environment for one call. gh sends the Enterprise token to any host but github.com, so it
 * is kept only for `GH_HOST`, as t3code's `environmentToken` restricts it: a host read from a
 * remote URL never gets it. The host probe never sees it either, as in t3code's `fromGh`.
 */
const environmentFor = (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> => {
  const at = args.indexOf("--hostname");
  const host = at === -1 ? undefined : args[at + 1]?.toLowerCase();
  const keep =
    args[0] !== "auth" && host !== undefined && env["GH_HOST"]?.trim().toLowerCase() === host;
  return keep ? { ...env } : { ...env, GH_ENTERPRISE_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "" };
};

/** A runner that spawns `gh`, killed with its process group past `GH_TIMEOUT_MS`. */
export const ghRunner =
  (options: GhOptions = {}): GhRunner =>
  (args) =>
    Effect.callback<GhOutput, GhRunError>((resume) => {
      let stdout = "";
      let stderr = "";
      let done = false;
      const finish = (effect: Effect.Effect<GhOutput, GhRunError>) => {
        if (done) return;
        done = true;
        resume(effect);
      };
      const child = NodeChildProcess.spawn(options.gh ?? "gh", [...args], {
        cwd: "/",
        env: environmentFor(args, { ...process.env, ...NON_INTERACTIVE, ...options.env }),
        stdio: ["ignore", "pipe", "pipe"],
        // Its own process group, so a timeout kills whatever gh started too.
        detached: true,
      });
      child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
      child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
      child.once("error", (error: NodeJS.ErrnoException) =>
        finish(
          Effect.fail(
            error.code === "ENOENT"
              ? { kind: "missing" }
              : { kind: "spawn", message: error.message },
          ),
        ),
      );
      child.once("close", (code) =>
        finish(Effect.succeed({ exitCode: code ?? 1, stdout, stderr })),
      );
      return Effect.sync(() => {
        if (done) return;
        done = true;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      });
    }).pipe(
      Effect.timeoutOption(GH_TIMEOUT_MS),
      // Wall time: gh runs on the OS's clock, and a TestClock would never end the wait.
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      Effect.flatMap((result) =>
        result._tag === "Some"
          ? Effect.succeed(result.value)
          : Effect.fail<GhRunError>({ kind: "timeout" }),
      ),
    );

/**
 * How a read failed, as t3code's `PullRequestProviderError` reasons go: `missing-tool` and
 * `unauthenticated` are unavailable, which waiting a sweep will not change.
 */
export type GitHubFailureReason =
  | "missing-tool"
  | "unauthenticated"
  | "rate-limited"
  | "not-found"
  | "failed";

export class GitHubFailure extends Schema.TaggedError<GitHubFailure>()("GitHubFailure", {
  reason: Schema.Literals([
    "missing-tool",
    "unauthenticated",
    "rate-limited",
    "not-found",
    "failed",
  ]),
  /** What the user reads, as t3code words it. */
  detail: Schema.String,
  host: Schema.String,
  /** When a rate-limited host takes requests again, epoch milliseconds. */
  retryAt: Schema.optionalKey(Schema.Number),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A missing CLI or a refused login: asking again next sweep will not help. */
export const isUnavailable = (failure: GitHubFailure) =>
  failure.reason === "missing-tool" || failure.reason === "unauthenticated";

const PULL_REQUEST_NOT_FOUND = "Pull request not found. Check the PR number or URL and try again.";
const MISSING_TOOL =
  "No GitHub credential for regent's Daemon. Set GH_TOKEN, or install the GitHub CLI and run `gh auth login`.";
const RATE_LIMITED = "GitHub API rate limit exceeded. Requests resume when the limit resets.";

const failure = (
  host: string,
  reason: GitHubFailureReason,
  detail: string,
  retryAt?: number,
): GitHubFailure =>
  new GitHubFailure({ host, reason, detail, ...(retryAt === undefined ? {} : { retryAt }) });

/** An HTTP answer as `gh api --include` prints it: status line, headers, a blank line, the body. */
interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

const parseIncluded = (stdout: string): Answer | undefined => {
  const match = /^HTTP\/[\d.]+ (\d{3})[^\n]*\r?\n/u.exec(stdout);
  if (match === null) return undefined;
  const end = stdout.search(/\r?\n\r?\n/u);
  const head = end === -1 ? stdout : stdout.slice(0, end);
  const body = end === -1 ? "" : stdout.slice(end).replace(/^\r?\n\r?\n/u, "");
  const headers: Record<string, string> = {};
  for (const line of head.split(/\r?\n/u).slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0)
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(match[1]), headers, body };
};

const retryAtFromHeader = (value: string | undefined, now: number): number | undefined => {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (/^\d+$/u.test(normalized)) {
    const retryAt = now + Number(normalized) * 1_000;
    return Number.isSafeInteger(retryAt) ? retryAt : undefined;
  }
  const retryAt = Date.parse(normalized);
  return Number.isFinite(retryAt) && retryAt > now ? retryAt : undefined;
};

/** When a refused host takes requests again: `Retry-After`, else the quota's reset. */
export const retryAtFrom = (
  headers: Readonly<Record<string, string | undefined>>,
  now: number,
): number | undefined => {
  const fromRetryAfter = retryAtFromHeader(headers["retry-after"], now);
  if (fromRetryAfter !== undefined) return fromRetryAfter;
  const reset = Number(headers["x-ratelimit-reset"]) * 1_000;
  return Number.isFinite(reset) && reset > now ? reset : undefined;
};

const namesLimit = (text: unknown): boolean =>
  typeof text === "string" && /rate limit|abuse detection mechanism/iu.test(text);

/**
 * HTTP 200 GraphQL rate limits use RATE_LIMITED or untyped errors with quota headers. A 403 is a
 * limit only when its quota, body or GraphQL errors name one (older hosts say "abuse detection
 * mechanism"): a proxy in front of GitHub Enterprise can refuse with `Retry-After` alone.
 */
export const isRateLimited = (input: {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly graphqlErrors?: ReadonlyArray<{ readonly type?: unknown; readonly message?: unknown }>;
  readonly body?: string;
}): boolean => {
  const { status, headers, graphqlErrors: errors } = input;
  return (
    status === 429 ||
    (errors !== undefined &&
      (headers["x-ratelimit-remaining"] === "0" ||
        errors.some(
          (error) =>
            error.type === "RATE_LIMITED" ||
            (typeof error.message === "string" &&
              /rate limit (already )?exceeded/iu.test(error.message)),
        ))) ||
    (status === 403 &&
      (headers["x-ratelimit-remaining"] === "0" ||
        namesLimit(input.body) ||
        (errors ?? []).some((error) => namesLimit(error.message))))
  );
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const graphqlErrorsOf = (
  body: unknown,
): ReadonlyArray<{ readonly type?: unknown; readonly message?: unknown }> | undefined => {
  const errors = (body as { readonly errors?: unknown } | undefined)?.errors;
  return Array.isArray(errors) && errors.length > 0 ? errors : undefined;
};

const messagesOf = (body: unknown): ReadonlyArray<string> => {
  const errors = graphqlErrorsOf(body);
  if (errors !== undefined)
    return errors.flatMap((error) => (typeof error.message === "string" ? [error.message] : []));
  const message = (body as { readonly message?: unknown } | undefined)?.message;
  return typeof message === "string" ? [message] : [];
};

/** A pull request as t3code's `NormalizedGitHubPullRequestRecord` carries it. */
export interface PullRequestRecord {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly closedAt: string | null;
  readonly mergedAt: string | null;
  /** ISO 8601. */
  readonly updatedAt: string;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string;
  readonly headRepositoryOwnerLogin?: string;
}

const trimmed = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
};

/** A GraphQL pull request node as a record, or null for one too malformed to use. */
const toPullRequestRecord = (node: unknown): PullRequestRecord | null => {
  if (typeof node !== "object" || node === null) return null;
  const raw = node as Record<string, unknown>;
  const title = trimmed(raw["title"]);
  const url = trimmed(raw["url"]);
  const baseRefName = trimmed(raw["baseRefName"]);
  const headRefName = trimmed(raw["headRefName"]);
  const updatedAt = trimmed(raw["updatedAt"]);
  const number = raw["number"];
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return null;
  if (!title || !url || !baseRefName || !headRefName || !updatedAt) return null;
  if (!Number.isFinite(Date.parse(updatedAt))) return null;
  const headRepository = raw["headRepository"] as Record<string, unknown> | null | undefined;
  const headOwner = raw["headRepositoryOwner"] as Record<string, unknown> | null | undefined;
  const explicitNameWithOwner = trimmed(headRepository?.["nameWithOwner"]);
  const headRepositoryName = trimmed(headRepository?.["name"]);
  const headRepositoryOwnerLogin =
    trimmed(headOwner?.["login"]) ??
    (explicitNameWithOwner?.includes("/") ? (explicitNameWithOwner.split("/")[0] ?? null) : null);
  const headRepositoryNameWithOwner =
    explicitNameWithOwner ??
    (headRepositoryOwnerLogin && headRepositoryName
      ? `${headRepositoryOwnerLogin}/${headRepositoryName}`
      : null);
  const mergedAt = trimmed(raw["mergedAt"]);
  const rawState = typeof raw["state"] === "string" ? raw["state"].toUpperCase() : "OPEN";
  return {
    number,
    title,
    url,
    baseRefName,
    headRefName,
    state:
      rawState === "MERGED" || mergedAt !== null
        ? "merged"
        : rawState === "CLOSED"
          ? "closed"
          : "open",
    isDraft: raw["isDraft"] === true,
    closedAt: trimmed(raw["closedAt"]),
    mergedAt,
    updatedAt,
    ...(typeof raw["isCrossRepository"] === "boolean"
      ? { isCrossRepository: raw["isCrossRepository"] }
      : {}),
    ...(headRepositoryNameWithOwner ? { headRepositoryNameWithOwner } : {}),
    ...(headRepositoryOwnerLogin ? { headRepositoryOwnerLogin } : {}),
  };
};

/** Reshapes a REST pull request into the GraphQL node so both decode the same way. */
const restPullRequestNode = (entry: unknown): unknown => {
  if (typeof entry !== "object" || entry === null) return null;
  // A REST record reshaped field by field; `toPullRequestRecord` validates every field it reads.
  const pr = entry as Record<string, any>;
  if (typeof pr["state"] !== "string" || typeof pr["head"] !== "object" || pr["head"] === null)
    return null;
  // As above: whatever the head repository holds is checked by `toPullRequestRecord`.
  const headRepo = pr["head"]["repo"] as Record<string, any> | null | undefined;
  return {
    number: pr["number"],
    title: pr["title"],
    url: pr["html_url"],
    baseRefName: pr["base"]?.["ref"],
    headRefName: pr["head"]["ref"],
    state: pr["merged_at"] == null ? pr["state"].toUpperCase() : "MERGED",
    isDraft: pr["draft"] === true,
    mergedAt: pr["merged_at"],
    closedAt: pr["closed_at"],
    updatedAt: pr["updated_at"],
    isCrossRepository: headRepo?.["full_name"] !== pr["base"]?.["repo"]?.["full_name"],
    headRepository: headRepo && { name: headRepo["name"], nameWithOwner: headRepo["full_name"] },
    headRepositoryOwner: headRepo && { login: headRepo["owner"]?.["login"] },
  };
};

const GRAPHQL_STATES = { open: "[OPEN]", all: "[OPEN, CLOSED, MERGED]" } as const;

/** t3code's `PullRequestsByHead` query, its states written in for `gh api`'s string fields. */
const pullRequestsByHead = (state: "open" | "all") =>
  "query PullRequestsByHead($owner: String!, $name: String!, $head: String!, $first: Int!) " +
  `{repository(owner: $owner, name: $name){pullRequests(headRefName: $head, states: ${GRAPHQL_STATES[state]}, ` +
  "first: $first, orderBy: {field: CREATED_AT, direction: DESC}){nodes{number title url " +
  "baseRefName headRefName headRefOid state isDraft mergedAt closedAt updatedAt isCrossRepository " +
  "headRepository{name nameWithOwner} headRepositoryOwner{__typename login}}}}}";

export interface GitHubApi {
  /** A REST `GET` of `path`'s JSON body. */
  readonly rest: (host: string, path: string) => Effect.Effect<unknown, GitHubFailure>;
  /** A GraphQL query's `data`; `fields` are its string variables, `ints` its integer ones. */
  readonly graphql: (
    host: string,
    query: string,
    fields: Readonly<Record<string, string>>,
    ints: Readonly<Record<string, number>>,
  ) => Effect.Effect<unknown, GitHubFailure>;
  /** Whether `gh` has a login for `host`, so a remote there is GitHub's. */
  readonly knowsHost: (host: string) => Effect.Effect<boolean, GitHubFailure>;
  /**
   * A head's pull requests in `locator`, newest first: `owner:ref` through REST, which filters by
   * owner, and a bare ref through GraphQL.
   */
  readonly listByHead: (input: {
    readonly locator: GitHubRepositoryLocator;
    readonly headSelector: string;
    readonly state: "open" | "all";
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<PullRequestRecord>, GitHubFailure>;
  /** One pull request by its repository and number, through REST (#948). */
  readonly byNumber: (input: {
    readonly locator: GitHubRepositoryLocator;
    readonly number: number;
  }) => Effect.Effect<PullRequestRecord, GitHubFailure>;
}

/** The GitHub client over `runner`, with each host's rate-limit pause. */
export const makeGitHubApi = Effect.fn("github.makeGitHubApi")(function* (runner: GhRunner) {
  const slots = yield* Semaphore.make(GH_CONCURRENCY);
  const pauses = new Map<string, { readonly retryAt: number; readonly attempt: number }>();

  const recordRateLimit = (host: string, retryAt: number | undefined, now: number) => {
    const previous = pauses.get(host);
    const attempt = (previous?.attempt ?? 0) + 1;
    const proposed =
      retryAt !== undefined && retryAt > now
        ? retryAt
        : now + Math.min(FALLBACK_COOLDOWN_MS * 2 ** (attempt - 1), MAX_FALLBACK_COOLDOWN_MS);
    const until =
      previous !== undefined && previous.retryAt > now
        ? Math.max(previous.retryAt, proposed)
        : proposed;
    pauses.set(host, { retryAt: until, attempt });
    return until;
  };

  /** One `gh api` call, settled as t3code's request policy settles an answer. */
  const call = Effect.fn("call")(function* (
    host: string,
    args: ReadonlyArray<string>,
    isGraphql: boolean,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const paused = pauses.get(host);
    if (paused !== undefined && paused.retryAt > startedAt)
      return yield* failure(host, "rate-limited", RATE_LIMITED, paused.retryAt);
    const output = yield* slots
      .withPermits(1)(runner(["api", "--hostname", host, "--include", ...args]))
      .pipe(
        Effect.mapError((error) =>
          error.kind === "missing"
            ? failure(host, "missing-tool", MISSING_TOOL)
            : failure(host, "failed", `Could not reach GitHub at ${host}.`),
        ),
      );
    const now = yield* Clock.currentTimeMillis;
    const answer = parseIncluded(output.stdout);
    if (answer === undefined) {
      // No HTTP answer: gh refused before it asked, or could not reach the host.
      return yield* /gh auth login/u.test(output.stderr)
        ? failure(
            host,
            "unauthenticated",
            `No GitHub credential for ${host}: run \`gh auth login --hostname ${host}\`.`,
          )
        : failure(host, "failed", `Could not reach GitHub at ${host}.`);
    }
    const body = parseJson(answer.body);
    const graphqlErrors = isGraphql ? graphqlErrorsOf(body) : undefined;
    if (
      isRateLimited({
        status: answer.status,
        headers: answer.headers,
        body: answer.body,
        ...(graphqlErrors === undefined ? {} : { graphqlErrors }),
      })
    ) {
      const retryAt = recordRateLimit(host, retryAtFrom(answer.headers, now), now);
      return yield* failure(host, "rate-limited", RATE_LIMITED, retryAt);
    }
    if (answer.status === 401)
      return yield* failure(
        host,
        "unauthenticated",
        "GitHub is not authenticated. Run `gh auth login` (or set GH_TOKEN) and retry.",
      );
    if (answer.status === 404) return yield* failure(host, "not-found", PULL_REQUEST_NOT_FOUND);
    if (answer.status < 200 || answer.status >= 300 || body === undefined) {
      const messages = messagesOf(body);
      return yield* failure(
        host,
        "failed",
        messages.length > 0
          ? `GitHub returned an error: ${messages.join("; ")}`
          : `GitHub returned HTTP ${answer.status}.`,
      );
    }
    // A late answer must not lift a pause another request set meanwhile (t3code's lease check).
    const current = pauses.get(host);
    if (current === undefined || current.retryAt <= now)
      pauses.set(host, { retryAt: 0, attempt: 0 });
    return body;
  });

  const rest: GitHubApi["rest"] = (host, path) => call(host, [path], false);

  const graphql: GitHubApi["graphql"] = (host, query, fields, ints) =>
    call(
      host,
      [
        "graphql",
        "-f",
        `query=${query}`,
        ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`]),
        ...Object.entries(ints).flatMap(([key, value]) => ["-F", `${key}=${value}`]),
      ],
      true,
    ).pipe(
      Effect.flatMap((body) => {
        const data = (body as { readonly data?: unknown }).data;
        const messages = messagesOf(body);
        if (data === undefined || data === null)
          return Effect.fail(
            failure(
              host,
              "failed",
              messages.length > 0
                ? `GitHub returned an error: ${messages.join("; ")}`
                : "GitHub returned an invalid change request list.",
            ),
          );
        return Effect.succeed(data);
      }),
    );

  const hosts = yield* Cache.makeWith(
    // t3code's `fromGh`: `gh auth token` exits nonzero when gh has no login for the host. Its
    // output is dropped unread. A probe that could not run is a failed read, never "not GitHub".
    (host: string) =>
      runner(["auth", "token", "--hostname", host]).pipe(
        Effect.map((output) => output.exitCode === 0),
        Effect.mapError((error) =>
          error.kind === "missing"
            ? failure(host, "missing-tool", MISSING_TOOL)
            : failure(host, "failed", `Could not ask gh about ${host}.`),
        ),
      ),
    {
      capacity: 32,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value ? KNOWN_HOST_TTL : UNKNOWN_HOST_TTL,
    },
  );

  const listByHead: GitHubApi["listByHead"] = Effect.fn("github.listByHead")(function* (input) {
    const { locator } = input;
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 100);
    const ownerMatch = /^([^:/\s]+):(.+)$/u.exec(input.headSelector.trim());
    const headRefName = ownerMatch?.[2] ?? input.headSelector.trim();
    if (ownerMatch) {
      // GraphQL cannot filter heads by owner, and names like a fork's `main` match thousands.
      const query = new URLSearchParams({
        head: `${ownerMatch[1]}:${headRefName}`,
        state: input.state,
        sort: "created",
        direction: "desc",
        per_page: String(HEAD_PROBE_LIMIT),
      });
      const body = yield* rest(
        locator.host,
        `repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.name)}/pulls?${query}`,
      );
      if (!Array.isArray(body))
        return yield* failure(
          locator.host,
          "failed",
          "GitHub returned an invalid change request list.",
        );
      return body
        .flatMap((entry) => {
          const record = toPullRequestRecord(restPullRequestNode(entry));
          return record === null ? [] : [record];
        })
        .filter((row) => input.state === "all" || row.state === input.state)
        .slice(0, limit);
    }
    const data = (yield* graphql(
      locator.host,
      pullRequestsByHead(input.state),
      { owner: locator.owner, name: locator.name, head: headRefName },
      { first: limit },
    )) as { readonly repository?: { readonly pullRequests?: { readonly nodes?: unknown } } | null };
    if (data.repository == null)
      return yield* failure(locator.host, "not-found", PULL_REQUEST_NOT_FOUND);
    const nodes = data.repository.pullRequests?.nodes;
    // A malformed answer is a failed read, which keeps the badge, never an empty list.
    if (!Array.isArray(nodes))
      return yield* failure(
        locator.host,
        "failed",
        "GitHub returned an invalid change request list.",
      );
    return nodes.flatMap((node) => {
      const record = toPullRequestRecord(node);
      return record === null ? [] : [record];
    });
  });

  const byNumber: GitHubApi["byNumber"] = Effect.fn("github.byNumber")(function* ({
    locator,
    number,
  }) {
    const body = yield* rest(
      locator.host,
      `repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.name)}/pulls/${number}`,
    );
    const record = toPullRequestRecord(restPullRequestNode(body));
    // A malformed answer is a failed read, which keeps the badge.
    if (record === null || record.number !== number)
      return yield* failure(locator.host, "failed", "GitHub returned an invalid pull request.");
    return record;
  });

  return {
    rest,
    graphql,
    knowsHost: (host) => Cache.get(hosts, host),
    listByHead,
    byNumber,
  } satisfies GitHubApi;
});
