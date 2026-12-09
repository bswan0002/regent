/**
 * A branch's pull request (#807): which pull request a checkout's branch has on GitHub, found the
 * way `gh` and t3code find it, and kept in a read cache.
 *
 * Ported from t3code at commit 73c1866 (MIT, see THIRD_PARTY_NOTICES.md),
 * `apps/server/src/git/GitManager.ts`: `branchPullRequest` and `lookupBranchPullRequest` (the
 * upstream ref, remotes, default branch, and the repository identity check before a result is
 * trusted), `resolveBranchHeadContext`, `resolveLookupHeadContext`, `findPublishedBranchRemote`,
 * `findRemoteTrackingRemote`, `isUnpublishedBranch`, `resolveHostingProvider`, `targetsRemote`,
 * `matchesBranchHeadContext`, `findOpenPr`, `findLatestPrForHeadContext` (prefer an open pull
 * request, then the most recently updated, across states), `prLookupCache` with its TTLs (an open
 * result 60 seconds, any other 5 minutes, a failure from 20 seconds doubling to 15 minutes), and
 * `resolveLastKnownPr`. The repository `gh` acts on follows
 * `packages/source-control-github/src/server/GitHubSourceControlProvider.ts`
 * (`resolveRepository`, `createsChangeRequestsIn`), and the head probe its `headBranchProbe`.
 *
 * Deviations (ADR-0022): regent reads git state afresh on every lookup, so t3code's five-minute
 * git-state memo, its `freshGitState` option, and its settled-result recheck have nothing to do;
 * the read cache in front of GitHub is the same. regent keeps no `t3-merge-base` or
 * `t3-pull-request` keys: a branch's base is `gh`'s `gh-merge-base`, and regent never checks a pull
 * request out onto a branch. `findMergedPrInHeadRepository` (`includeHeadRepository`) has no caller
 * here, as in t3code's discovery.
 */
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import { gitExit } from "../workspaces/git.ts";
import {
  GitHubFailure,
  type GitHubApi,
  HEAD_PROBE_LIMIT,
  type PullRequestRecord,
} from "./github.ts";
import {
  type GitHubRepositoryLocator,
  gitHubApiHostForRemote,
  parseGitHubRepositorySelector,
  parseGitRemoteHost,
  parseGitRemoteRepository,
  pullRequestRepositoryKey,
  repositoryKeyFromRemote,
  resolveGitHubRepository,
} from "./remotes.ts";

const PR_LOOKUP_CACHE_TTL = Duration.seconds(60);
const PR_LOOKUP_NO_OPEN_PR_CACHE_TTL = Duration.minutes(5);
const PR_LOOKUP_FAILURE_BASE_TTL_MS = 20_000;
const PR_LOOKUP_FAILURE_MAX_TTL_MS = 15 * 60 * 1000;
const PR_LOOKUP_CACHE_CAPACITY = 2_048;
// Shared by every background caller, so discovery cannot fill the git and gh process slots.
const BRANCH_PR_LOOKUP_CONCURRENCY = 4;
const GIT_TIMEOUT_MS = 5_000;

/**
 * Throttled lookups fail fast, so a flat failure TTL would retry faster than a healthy
 * lookup refreshes. Backing off per branch keeps a 429 from becoming sustained pressure.
 */
export const prLookupFailureTtlMs = (consecutiveFailures: number): number =>
  Math.min(
    PR_LOOKUP_FAILURE_BASE_TTL_MS * 2 ** Math.max(0, consecutiveFailures - 1),
    PR_LOOKUP_FAILURE_MAX_TTL_MS,
  );

export interface BranchHeadContext {
  readonly localBranch: string;
  readonly headBranch: string;
  readonly headSelectors: ReadonlyArray<string>;
  readonly preferredHeadSelector: string;
  readonly remoteName: string | null;
  readonly headRemoteUrlKey: string | null;
  readonly targetRemoteUrlKey: string | null;
  readonly headRepositoryNameWithOwner: string | null;
  readonly headRepositoryOwnerLogin: string | null;
  readonly isCrossRepository: boolean;
}

/** A branch's pull request, with the repository its URL puts it in. */
export interface BranchPullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly closedAt: string | null;
  readonly mergedAt: string | null;
  /** The pull request's repository, `host/owner/name`: hosting CLIs may target upstream. */
  readonly repositoryKey: string | null;
  /** The API host the lookup asked. */
  readonly host: string;
}

/** The facts a last-known result is checked against before it is reused (`resolveLastKnownPr`). */
export interface LastKnownHead {
  readonly upstreamRef: string | null;
  readonly headBranch: string;
  readonly remoteName: string | null;
  readonly headRemoteUrlKey: string | null;
}

/**
 * Whether a pull request read against `lastKnown` still belongs to the branch as git now has it:
 * the same head branch, and the same head remote's repository, or failing that the same remote.
 */
export const lastKnownApplies = (lastKnown: LastKnownHead, current: LastKnownHead): boolean => {
  if (lastKnown.headBranch !== current.headBranch) return false;
  // Config read failures become null; require both remote URLs before treating a mismatch as real.
  if (lastKnown.headRemoteUrlKey !== null && current.headRemoteUrlKey !== null)
    return lastKnown.headRemoteUrlKey === current.headRemoteUrlKey;
  if (
    lastKnown.upstreamRef !== null &&
    current.upstreamRef !== null &&
    lastKnown.remoteName !== null &&
    current.remoteName !== null
  ) {
    return lastKnown.remoteName === current.remoteName;
  }
  return true;
};

const normalizeOptional = (value: string | null | undefined) => {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
};
const lower = (value: string | null | undefined) => normalizeOptional(value)?.toLowerCase() ?? null;

const ownerOf = (nameWithOwner: string | null): string | null => {
  // The first segment only: a nested path's owner is its top-level group.
  const [owner] = (nameWithOwner?.trim() ?? "").split("/");
  return normalizeOptional(owner);
};

const headIdentityOf = (nameWithOwner: string | null, ownerLogin: string | null) => {
  const repositoryNameWithOwner = lower(nameWithOwner);
  return {
    repositoryNameWithOwner,
    ownerLogin: lower(ownerLogin) ?? ownerOf(repositoryNameWithOwner),
  };
};

/** Whether `pr`'s head is the branch's: its ref, and its repository and owner where both are known. */
export const matchesBranchHeadContext = (
  pr: PullRequestRecord,
  headContext: Pick<
    BranchHeadContext,
    "headBranch" | "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin" | "isCrossRepository"
  >,
): boolean => {
  if (pr.headRefName !== headContext.headBranch) return false;
  const expectedHead = headIdentityOf(
    headContext.headRepositoryNameWithOwner,
    headContext.headRepositoryOwnerLogin,
  );
  const pullRequestHead = headIdentityOf(
    pr.headRepositoryNameWithOwner ?? null,
    pr.headRepositoryOwnerLogin ?? null,
  );
  if (expectedHead.repositoryNameWithOwner) {
    if (
      pullRequestHead.repositoryNameWithOwner &&
      expectedHead.repositoryNameWithOwner !== pullRequestHead.repositoryNameWithOwner
    )
      return false;
    if (
      expectedHead.ownerLogin &&
      pullRequestHead.ownerLogin &&
      expectedHead.ownerLogin !== pullRequestHead.ownerLogin
    )
      return false;
  }
  if (
    expectedHead.ownerLogin &&
    pullRequestHead.ownerLogin &&
    expectedHead.ownerLogin !== pullRequestHead.ownerLogin
  )
    return false;
  if (headContext.isCrossRepository) {
    if (pr.isCrossRepository === false) return false;
    return !(
      (expectedHead.repositoryNameWithOwner || expectedHead.ownerLogin) &&
      !pullRequestHead.repositoryNameWithOwner &&
      !pullRequestHead.ownerLogin
    );
  }
  if (pr.isCrossRepository === true) {
    if (
      (!expectedHead.repositoryNameWithOwner && !expectedHead.ownerLogin) ||
      (!pullRequestHead.repositoryNameWithOwner && !pullRequestHead.ownerLogin)
    )
      return false;
  }
  return true;
};

/** Newest `updatedAt` first. */
const byUpdatedAtDesc = (a: PullRequestRecord, b: PullRequestRecord) =>
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const appendUnique = (values: Array<string>, next: string | null | undefined) => {
  const trimmed = next?.trim() ?? "";
  if (trimmed.length > 0 && !values.includes(trimmed)) values.push(trimmed);
};

const publishedRemoteName = (branchRemote: string | null) =>
  branchRemote === "." ? null : branchRemote;

/** A remote ref's branch: `origin/a/b` under remote `origin` is `a/b`. */
const branchOfRemoteRef = (ref: string, remoteName: string | null): string => {
  const normalized = ref.trim().replace(/^refs\/remotes\//u, "");
  if (normalized.length === 0) return "";
  if (remoteName && normalized.startsWith(`${remoteName}/`))
    return normalized.slice(remoteName.length + 1);
  const slash = normalized.indexOf("/");
  return slash === -1 ? normalized : normalized.slice(slash + 1);
};

const lines = (stdout: string) =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

const gitFailure = (detail: string) => new GitHubFailure({ reason: "failed", detail, host: "" });

export interface BranchPullRequestLookup {
  /**
   * The branch's pull request, or null when it has none (or no GitHub remote). `refresh` asks
   * GitHub past the read cache. Fails when git or GitHub could not answer.
   */
  readonly branchPullRequest: (
    input: { readonly cwd: string; readonly branch: string },
    options?: { readonly refresh?: boolean },
  ) => Effect.Effect<
    { readonly pr: BranchPullRequest | null; readonly head: LastKnownHead },
    GitHubFailure
  >;
  /** The branch's head as git has it now, for a last-known check; undefined when git cannot say. */
  readonly currentHead: (input: {
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<LastKnownHead | undefined>;
  /**
   * The repository `gh` targets from the checkout, `host/owner/name`: a project's identity, which
   * a found pull request must be in. Null when the checkout has no GitHub remote.
   */
  readonly repositoryKey: (cwd: string) => Effect.Effect<string | null>;
}

export const makeBranchPullRequestLookup = Effect.fn("branchPullRequest.make")(function* (
  api: GitHubApi,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const lookups = yield* Semaphore.make(BRANCH_PR_LOOKUP_CONCURRENCY);

  const exec = (cwd: string, args: ReadonlyArray<string>) =>
    gitExit(cwd, args, GIT_TIMEOUT_MS).pipe(Effect.mapError((error) => gitFailure(error.detail)));
  const stdoutOf = (cwd: string, args: ReadonlyArray<string>) =>
    exec(cwd, args).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout)
          : Effect.fail(gitFailure(`git ${args.join(" ")} exited with code ${result.exitCode}.`)),
      ),
    );
  const readConfigValue = (cwd: string, key: string) =>
    exec(cwd, ["config", "--get", key]).pipe(
      Effect.map((result) => (result.exitCode === 0 ? normalizeOptional(result.stdout) : null)),
    );
  const readConfigValueNullable = (cwd: string, key: string) =>
    readConfigValue(cwd, key).pipe(Effect.orElseSucceed(() => null));
  // Git fetches from a remote's first URL; `config --get` returns the last of several.
  const readRemoteUrlNullable = (cwd: string, remoteName: string) =>
    exec(cwd, ["config", "--get-all", `remote.${remoteName}.url`]).pipe(
      Effect.map((result) => result.stdout.split("\n", 1)[0]?.trim() || null),
      Effect.orElseSucceed(() => null),
    );
  const readRemotes = (cwd: string) => stdoutOf(cwd, ["remote"]).pipe(Effect.map(lines));
  const readBranchBase = (cwd: string, branch: string) =>
    readConfigValueNullable(cwd, `branch.${branch}.gh-merge-base`);

  /** The host a checkout's remote is on, when it is GitHub's or `gh` knows it. */
  const githubHostOf = Effect.fn("githubHostOf")(function* (remoteUrl: string | null) {
    if (remoteUrl === null) return null;
    const recognized = gitHubApiHostForRemote(remoteUrl);
    if (recognized !== null) return recognized;
    // A GitHub Enterprise Server on a name of its own: GitHub's when gh has a login there.
    const remote = parseGitRemoteHost(remoteUrl);
    if (remote === null) return null;
    return (yield* api.knowsHost(remote.host)) ? remote.host : null;
  });

  /** The host a branch's pull requests live on: its remote's, else origin's. */
  const resolveHostingProvider = Effect.fn("resolveHostingProvider")(function* (
    cwd: string,
    branch: string | null,
  ) {
    const preferredRemoteName =
      branch === null
        ? "origin"
        : ((yield* readConfigValueNullable(cwd, `branch.${branch}.remote`)) ?? "origin");
    const remoteUrl =
      (yield* readRemoteUrlNullable(cwd, preferredRemoteName)) ??
      (yield* readRemoteUrlNullable(cwd, "origin"));
    const host = yield* githubHostOf(remoteUrl);
    return host === null || remoteUrl === null ? null : { host, remoteUrl };
  });

  /** `gh`'s pick of repository in the checkout: `GH_REPO`, else its remotes. */
  const resolveRepository = Effect.fn("resolveRepository")(function* (
    cwd: string,
    hostHint: string | undefined,
    contextRemote?: string,
  ) {
    const defaultHost = (hostHint ?? env["GH_HOST"] ?? "github.com").toLowerCase();
    const envRepository = env["GH_REPO"]?.trim();
    if (envRepository) {
      const locator = parseGitHubRepositorySelector(envRepository, defaultHost);
      if (locator !== null) return locator;
    }
    const [remotes, resolved] = yield* Effect.all([
      exec(cwd, ["remote", "-v"]),
      exec(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
    ]).pipe(Effect.orElseSucceed(() => [null, null] as const));
    const { host, locator } = resolveGitHubRepository({
      remotes: remotes?.exitCode === 0 ? remotes.stdout : "",
      resolved: resolved?.exitCode === 0 ? resolved.stdout : "",
      hostHint,
      defaultHost,
    });
    if (locator !== null) return locator;
    if (contextRemote !== undefined) {
      const path = parseGitRemoteRepository(contextRemote)?.path;
      const fallback =
        path === undefined ? null : parseGitHubRepositorySelector(`${host}/${path}`, host);
      if (fallback !== null) return fallback;
    }
    return yield* new GitHubFailure({
      reason: "failed",
      host,
      detail: `No GitHub repository on ${host} was found among this checkout's git remotes.`,
    });
  });

  // Whether the remote's host creates change requests in this remote's repository. A host's tools
  // can let configuration, such as gh's default repository, name another one.
  const targetsRemote = Effect.fn("targetsRemote")(function* (
    cwd: string,
    remote: { readonly remoteUrl: string | null; readonly repositoryNameWithOwner: string | null },
  ) {
    const host = yield* githubHostOf(remote.remoteUrl);
    if (host === null) return true;
    const target = remote.repositoryNameWithOwner?.toLowerCase();
    const fromEnvironment = parseGitHubRepositorySelector(env["GH_REPO"] ?? "", host);
    if (fromEnvironment !== null)
      return (
        fromEnvironment.host === host &&
        `${fromEnvironment.owner}/${fromEnvironment.name}`.toLowerCase() === target
      );
    const [remotes, resolved] = yield* Effect.all([
      exec(cwd, ["remote", "-v"]),
      exec(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
    ]).pipe(Effect.orElseSucceed(() => [null, null] as const));
    const { locator } = resolveGitHubRepository({
      remotes: remotes?.exitCode === 0 ? remotes.stdout : "",
      resolved: resolved?.exitCode === 0 ? resolved.stdout : "",
      hostHint: host,
      defaultHost: host,
    });
    return locator === null || `${locator.owner}/${locator.name}`.toLowerCase() === target;
  });

  const resolveRemoteRepositoryContext = Effect.fn("resolveRemoteRepositoryContext")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (!remoteName)
      return {
        remoteUrl: null,
        remoteUrlKey: null,
        repositoryNameWithOwner: null,
        ownerLogin: null,
      };
    const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
    const repositoryNameWithOwner =
      remoteUrl === null ? null : (parseGitRemoteRepository(remoteUrl)?.path ?? null);
    return {
      remoteUrl,
      remoteUrlKey: remoteUrl ? repositoryKeyFromRemote(remoteUrl) : null,
      repositoryNameWithOwner,
      ownerLogin: ownerOf(repositoryNameWithOwner),
    };
  });

  const resolveBranchHeadContext = Effect.fn("resolveBranchHeadContext")(function* (
    cwd: string,
    details: {
      readonly branch: string;
      readonly upstreamRef: string | null;
      readonly remoteName?: string;
    },
  ) {
    const branchRemote =
      details.remoteName ??
      (yield* readConfigValueNullable(cwd, `branch.${details.branch}.remote`));
    const remoteName = publishedRemoteName(branchRemote);
    const headBranchFromUpstream =
      details.upstreamRef && branchRemote !== "."
        ? branchOfRemoteRef(details.upstreamRef, remoteName)
        : "";
    const headBranch = headBranchFromUpstream.length > 0 ? headBranchFromUpstream : details.branch;
    const shouldProbeLocalBranchSelector =
      headBranchFromUpstream.length === 0 || headBranch === details.branch;
    const remoteRepository = yield* resolveRemoteRepositoryContext(cwd, remoteName);
    const originRepository =
      remoteName === "origin"
        ? remoteRepository
        : yield* resolveRemoteRepositoryContext(cwd, "origin");

    // With no origin to compare against, the only remote is the repository change requests
    // are created in unless the host's own configuration names another, so a branch on it is
    // not a fork. With several remotes, or with that other target, it may still be a fork.
    const isOnlyRemote =
      remoteName !== null &&
      remoteName !== "origin" &&
      originRepository.remoteUrlKey === null &&
      (yield* readRemotes(cwd).pipe(
        Effect.map((remotes) => remotes.length),
        Effect.orElseSucceed(() => 0),
      )) === 1 &&
      (yield* targetsRemote(cwd, remoteRepository));
    const isForeignRemote = remoteName !== null && remoteName !== "origin" && !isOnlyRemote;
    const isCrossRepository =
      (remoteRepository.repositoryNameWithOwner !== null &&
      originRepository.repositoryNameWithOwner !== null
        ? remoteRepository.repositoryNameWithOwner.toLowerCase() !==
          originRepository.repositoryNameWithOwner.toLowerCase()
        : isForeignRemote && remoteRepository.repositoryNameWithOwner !== null) ||
      // A fork as origin, with the host targeting another remote such as upstream.
      (remoteName !== null &&
        !isOnlyRemote &&
        remoteRepository.repositoryNameWithOwner !== null &&
        !(yield* targetsRemote(cwd, remoteRepository)));

    const ownerHeadSelector =
      remoteRepository.ownerLogin && headBranch.length > 0
        ? `${remoteRepository.ownerLogin}:${headBranch}`
        : null;
    const remoteAliasHeadSelector =
      remoteName && headBranch.length > 0 ? `${remoteName}:${headBranch}` : null;
    const shouldProbeRemoteOwnedSelectors = isCrossRepository || isForeignRemote;
    const headSelectors: Array<string> = [];
    if (isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }
    if (shouldProbeLocalBranchSelector) appendUnique(headSelectors, details.branch);
    appendUnique(headSelectors, headBranch !== details.branch ? headBranch : null);
    if (!isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }
    return {
      localBranch: details.branch,
      headBranch,
      headSelectors,
      preferredHeadSelector:
        ownerHeadSelector && isCrossRepository ? ownerHeadSelector : headBranch,
      remoteName,
      headRemoteUrlKey:
        remoteRepository.remoteUrlKey ??
        (remoteName === null ? originRepository.remoteUrlKey : null),
      targetRemoteUrlKey: originRepository.remoteUrlKey,
      headRepositoryNameWithOwner: remoteRepository.repositoryNameWithOwner,
      headRepositoryOwnerLogin: remoteRepository.ownerLogin,
      isCrossRepository,
    } satisfies BranchHeadContext;
  });

  // Remote names can contain slashes; match refs literally.
  const findRemoteTrackingRemote = Effect.fn("findRemoteTrackingRemote")(function* (
    cwd: string,
    branch: string,
    preferredRemoteName: string | null,
  ) {
    if (branch.length === 0) return null;
    const remoteNames = yield* readRemotes(cwd);
    if (remoteNames.length === 0) return null;
    const refs = new Set(
      lines(
        yield* stdoutOf(cwd, [
          "for-each-ref",
          "--format=%(refname)",
          ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
        ]),
      ),
    );
    const matching = remoteNames.filter((name) => refs.has(`refs/remotes/${name}/${branch}`));
    if (preferredRemoteName !== null && matching.includes(preferredRemoteName))
      return preferredRemoteName;
    if (matching.includes("origin")) return "origin";
    return matching[0] ?? null;
  });

  const findPublishedBranchRemote = Effect.fn("findPublishedBranchRemote")(function* (
    cwd: string,
    branch: string,
  ) {
    const localRef = `refs/heads/${branch}`;
    const remoteNames = yield* readRemotes(cwd);
    if (remoteNames.length === 0) return null;
    const refs = yield* stdoutOf(cwd, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)",
      localRef,
      ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
    ]);
    const oidByRef = new Map(
      lines(refs)
        .map((line) => line.split("\u0000"))
        .filter((entry): entry is [string, string] => entry.length === 2),
    );
    const localOid = oidByRef.get(localRef);
    if (!localOid) return null;
    const remoteRefs = remoteNames.flatMap((name) => {
      const oid = oidByRef.get(`refs/remotes/${name}/${branch}`);
      return oid ? [{ name, oid }] : [];
    });
    const exactRemotes = remoteRefs.filter((remote) => remote.oid === localOid);
    if (exactRemotes.length > 1) return null;
    let remoteName = exactRemotes[0]?.name;
    if (remoteName === undefined) {
      const ancestorRemotes = yield* Effect.forEach(
        remoteRefs,
        (remote) =>
          exec(cwd, ["merge-base", "--is-ancestor", remote.oid, localOid]).pipe(
            Effect.flatMap((result) =>
              // Exit 1 means non-ancestor; other failures must reject inference rather than pick another fork.
              result.exitCode === 0
                ? Effect.succeed(remote.name)
                : result.exitCode === 1
                  ? Effect.succeed(null)
                  : Effect.fail(gitFailure("Ancestry probe failed; rejecting ancestry inference.")),
            ),
          ),
        { concurrency: "unbounded" },
      );
      const matches = ancestorRemotes.filter((name) => name !== null);
      if (matches.length !== 1) return null;
      remoteName = matches[0];
    }
    if (remoteName === undefined) return null;
    return (yield* readRemoteUrlNullable(cwd, remoteName)) === null ? null : remoteName;
  });

  // worktree add can set the branch's base as upstream; that is not its published PR head.
  const resolveLookupHeadContext = Effect.fn("resolveLookupHeadContext")(function* (
    cwd: string,
    details: {
      readonly branch: string;
      readonly upstreamRef: string | null;
      readonly defaultBranch: string | null;
      readonly remoteName?: string;
    },
  ) {
    const headContext = yield* resolveBranchHeadContext(cwd, details);
    if (details.upstreamRef === null) {
      const remoteName = yield* findPublishedBranchRemote(cwd, details.branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (remoteName !== null && remoteName !== headContext.remoteName) {
        return {
          headContext: yield* resolveBranchHeadContext(cwd, { ...details, remoteName }),
          lookup: true,
        };
      }
    }
    // A fork's default branch can be a PR head. When that fork is origin it is also where new
    // branches start, so a branch tracking it is not taken as its head.
    const tracksForkHead = headContext.isCrossRepository && headContext.remoteName !== "origin";
    if (headContext.headBranch === details.branch || tracksForkHead)
      return { headContext, lookup: true };
    const upstreamHeadIsBase =
      headContext.headBranch === details.defaultBranch ||
      (details.defaultBranch === null &&
        (headContext.headBranch === "main" || headContext.headBranch === "master")) ||
      headContext.headBranch === (yield* readBranchBase(cwd, details.branch));
    if (!upstreamHeadIsBase) return { headContext, lookup: true };
    const remoteName = yield* findRemoteTrackingRemote(
      cwd,
      details.branch,
      headContext.remoteName,
    ).pipe(Effect.orElseSucceed(() => null));
    if (remoteName === null) return { headContext, lookup: false };
    return {
      headContext: yield* resolveBranchHeadContext(cwd, {
        branch: details.branch,
        upstreamRef: null,
        remoteName,
      }),
      lookup: true,
    };
  });

  const isUnpublishedBranch = Effect.fn("isUnpublishedBranch")(
    function* (cwd: string, headContext: BranchHeadContext) {
      if (headContext.headBranch.length === 0) return false;
      const [configuredRemote, configuredMerge] = yield* Effect.all([
        readConfigValue(cwd, `branch.${headContext.localBranch}.remote`),
        readConfigValue(cwd, `branch.${headContext.localBranch}.merge`),
      ]);
      if (configuredRemote !== null && configuredRemote !== "." && configuredMerge !== null)
        return false;
      const tracksAnyRemote =
        (yield* stdoutOf(cwd, [
          "for-each-ref",
          "--count=1",
          "--format=%(refname)",
          "refs/remotes",
        ])).trim().length > 0;
      const trackedRemote = yield* findRemoteTrackingRemote(cwd, headContext.headBranch, null);
      return tracksAnyRemote && trackedRemote === null;
    },
    Effect.orElseSucceed(() => false),
  );

  // GitHub matches bare heads; read a full page to disambiguate forks by owner. A default branch
  // collides with most forks, so its owner-qualified lookup has GitHub filter by owner instead.
  const headBranchProbe = (headSelectors: ReadonlyArray<string>, ownerHeadSelector?: string) =>
    ownerHeadSelector
      ? [ownerHeadSelector]
      : headSelectors.filter((selector) => !selector.includes(":"));

  const findOpenPr = Effect.fn("findOpenPr")(function* (
    locator: GitHubRepositoryLocator,
    headContext: BranchHeadContext,
    ownerHeadSelector?: string,
  ) {
    for (const headSelector of headBranchProbe(headContext.headSelectors, ownerHeadSelector)) {
      const pullRequests = yield* api.listByHead({
        locator,
        headSelector,
        state: "open",
        limit: HEAD_PROBE_LIMIT,
      });
      const first = pullRequests.find((pr) => matchesBranchHeadContext(pr, headContext));
      if (first) return { ...first, state: "open" as const };
    }
    return null;
  });

  const findLatestPrForHeadContext = Effect.fn("findLatestPrForHeadContext")(function* (
    locator: GitHubRepositoryLocator,
    headContext: BranchHeadContext,
    defaultBranch: string | null,
  ) {
    const parsedByNumber = new Map<number, PullRequestRecord>();
    const selectors = headBranchProbe(
      headContext.headSelectors,
      headContext.headBranch === defaultBranch && headContext.headRepositoryOwnerLogin
        ? `${headContext.headRepositoryOwnerLogin}:${defaultBranch}`
        : undefined,
    );
    let pageWasFull = false;
    for (const headSelector of selectors) {
      const pullRequests = yield* api.listByHead({
        locator,
        headSelector,
        state: "all",
        limit: HEAD_PROBE_LIMIT,
      });
      pageWasFull ||= pullRequests.length >= HEAD_PROBE_LIMIT;
      for (const pr of pullRequests)
        if (matchesBranchHeadContext(pr, headContext)) parsedByNumber.set(pr.number, pr);
    }
    const parsed = [...parsedByNumber.values()].sort(byUpdatedAtDesc);
    const latestOpenPr = parsed.find((pr) => pr.state === "open");
    if (latestOpenPr) return latestOpenPr;
    // Forks reusing the head name can fill the page before the branch's own open PR.
    if (pageWasFull) {
      const openPr = yield* findOpenPr(
        locator,
        headContext,
        headContext.headRepositoryOwnerLogin
          ? `${headContext.headRepositoryOwnerLogin}:${headContext.headBranch}`
          : undefined,
      );
      if (openPr) return openPr;
    }
    return parsed[0] ?? null;
  });

  interface LookupDetails {
    readonly branch: string;
    readonly upstreamRef: string | null;
    readonly defaultBranch: string | null;
    readonly localBranchExists: boolean;
    readonly remoteName?: string;
  }

  const prLookupCacheKey = (cwd: string, details: LookupDetails) =>
    [
      cwd,
      details.branch,
      details.upstreamRef ?? "",
      details.defaultBranch ?? "",
      details.localBranchExists ? "1" : "0",
      details.remoteName ?? "",
    ].join("\u0000");

  const failureStreaks = new Map<string, number>();
  const nextFailureTtl = (key: string) => {
    if (!failureStreaks.has(key) && failureStreaks.size >= PR_LOOKUP_CACHE_CAPACITY) {
      const oldest = failureStreaks.keys().next().value;
      if (oldest !== undefined) failureStreaks.delete(oldest);
    }
    const streak = (failureStreaks.get(key) ?? 0) + 1;
    failureStreaks.set(key, streak);
    return Duration.millis(prLookupFailureTtlMs(streak));
  };

  const prLookupCache = yield* Cache.makeWith(
    (key: string) => {
      const [
        cwd = "",
        branch = "",
        upstreamRef = "",
        defaultBranch = "",
        branchExists = "1",
        remoteName = "",
      ] = key.split("\u0000");
      const details = {
        branch,
        upstreamRef: upstreamRef.length > 0 ? upstreamRef : null,
        defaultBranch: defaultBranch.length > 0 ? defaultBranch : null,
        localBranchExists: branchExists !== "0",
        ...(remoteName.length > 0 ? { remoteName } : {}),
      };
      return Effect.gen(function* () {
        const { headContext, lookup } = yield* resolveLookupHeadContext(cwd, details);
        if (!lookup) return { latest: null, headContext, host: null };
        if (
          details.localBranchExists &&
          (details.upstreamRef === null || headContext.remoteName === null) &&
          (yield* isUnpublishedBranch(cwd, headContext))
        ) {
          return { latest: null, headContext, host: null };
        }
        const hosting = yield* resolveHostingProvider(cwd, branch);
        // No GitHub remote: nothing to look up, as t3code skips a project with no repository.
        if (hosting === null) return { latest: null, headContext, host: null };
        const locator = yield* resolveRepository(cwd, hosting.host, hosting.remoteUrl);
        const latest = yield* findLatestPrForHeadContext(
          locator,
          headContext,
          details.defaultBranch,
        );
        return { latest, headContext, host: locator.host };
      });
    },
    {
      capacity: PR_LOOKUP_CACHE_CAPACITY,
      timeToLive: (exit, key) => {
        if (Exit.isSuccess(exit)) {
          failureStreaks.delete(key);
          return exit.value.latest?.state === "open"
            ? PR_LOOKUP_CACHE_TTL
            : PR_LOOKUP_NO_OPEN_PR_CACHE_TTL;
        }
        return nextFailureTtl(key);
      },
    },
  );

  const resolvePrLookupRepositoryIdentity = Effect.fn("resolvePrLookupRepositoryIdentity")(
    function* (cwd: string, branch: string, remoteNameOverride: string | undefined) {
      const readRemoteUrlKey = (remoteName: string | null) =>
        remoteName === null
          ? Effect.succeed(null)
          : readRemoteUrlNullable(cwd, remoteName).pipe(
              Effect.map((remoteUrl) => (remoteUrl ? repositoryKeyFromRemote(remoteUrl) : null)),
            );
      const remoteName = publishedRemoteName(
        remoteNameOverride ?? (yield* readConfigValueNullable(cwd, `branch.${branch}.remote`)),
      );
      const [headRemoteUrlKey, targetRemoteUrlKey] =
        remoteName === "origin"
          ? yield* readRemoteUrlKey("origin").pipe(Effect.map((key) => [key, key] as const))
          : yield* Effect.all([readRemoteUrlKey(remoteName), readRemoteUrlKey("origin")]);
      return {
        remoteName,
        headRemoteUrlKey: headRemoteUrlKey ?? (remoteName === null ? targetRemoteUrlKey : null),
        targetRemoteUrlKey,
      };
    },
  );

  /** The details the cache key is made of, read from git. Null when the checkout has no remote. */
  const readLookupDetails = Effect.fn("readLookupDetails")(function* (cwd: string, branch: string) {
    const remoteNames = yield* readRemotes(cwd);
    const [firstRemoteName] = remoteNames;
    if (firstRemoteName === undefined) return null;
    const branchRef = yield* stdoutOf(cwd, [
      "for-each-ref",
      "--format=%(refname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)",
      `refs/heads/${branch}`,
    ]);
    const exactBranch = branchRef
      .split("\n")
      .find((line) => line.split("\u0000", 1)[0] === `refs/heads/${branch}`);
    const [refName = "", savedUpstream = "", savedRemoteName = "", savedRemoteRef = ""] =
      exactBranch?.split("\u0000") ?? [];
    const localBranchExists = refName.length > 0;
    let upstreamRef: string | null = null;
    let remoteName: string | null = null;
    if (savedUpstream.length > 0) {
      if (savedRemoteName.length === 0 || savedRemoteRef.length === 0)
        return yield* gitFailure(`Saved upstream for ${branch} is incomplete.`);
      remoteName = savedRemoteName;
      upstreamRef = `${remoteName}/${savedRemoteRef.replace(/^refs\/heads\//u, "")}`;
    } else if (!localBranchExists) {
      const refNames = new Set(
        lines(yield* stdoutOf(cwd, ["for-each-ref", "--format=%(refname)", "refs/remotes"])),
      );
      const matching = remoteNames.filter((candidate) =>
        refNames.has(`refs/remotes/${candidate}/${branch}`),
      );
      if (matching.length > 1)
        return yield* gitFailure(
          `Multiple remotes track ${branch}. Its pull request is ambiguous.`,
        );
      remoteName = matching[0] ?? null;
      if (remoteName !== null) upstreamRef = `${remoteName}/${branch}`;
    }
    const defaultRemoteName = remoteNames.includes("origin") ? "origin" : firstRemoteName;
    // Unlike `symbolic-ref`, this fails when the remote deleted the branch HEAD points at.
    const defaultBranch = yield* exec(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--symbolic-full-name",
      `refs/remotes/${defaultRemoteName}/HEAD`,
    ]).pipe(
      Effect.map((result) => {
        const prefix = `refs/remotes/${defaultRemoteName}/`;
        const ref = result.stdout.trim();
        if (result.exitCode !== 0 || !ref.startsWith(prefix)) return null;
        const name = ref.slice(prefix.length);
        return name.length > 0 && name !== "HEAD" ? name : null;
      }),
      Effect.orElseSucceed(() => null),
    );
    return {
      branch,
      upstreamRef,
      defaultBranch,
      localBranchExists,
      ...(localBranchExists || remoteName === null ? {} : { remoteName }),
    } satisfies LookupDetails;
  });

  const lookupBranchPullRequest = Effect.fn("lookupBranchPullRequest")(function* (
    cwd: string,
    branch: string,
    refresh: boolean,
  ) {
    const details = yield* readLookupDetails(cwd, branch);
    if (details === null) return null;
    const cacheKey = prLookupCacheKey(cwd, details);
    if (refresh) yield* Cache.invalidate(prLookupCache, cacheKey);
    let cached = yield* Cache.get(prLookupCache, cacheKey);
    // Lookup may use a fork instead of the saved upstream; verify the remote actually queried.
    const identityRemoteName = (headContext: BranchHeadContext) =>
      headContext.remoteName ?? details.remoteName ?? undefined;
    const canVerify = (
      headContext: BranchHeadContext,
      identity: {
        readonly headRemoteUrlKey: string | null;
        readonly targetRemoteUrlKey: string | null;
      },
    ) =>
      !(
        (headContext.headRemoteUrlKey !== null && identity.headRemoteUrlKey === null) ||
        (headContext.targetRemoteUrlKey !== null && identity.targetRemoteUrlKey === null)
      );
    const sameIdentity = (
      headContext: BranchHeadContext,
      identity: {
        readonly headRemoteUrlKey: string | null;
        readonly targetRemoteUrlKey: string | null;
      },
    ) =>
      headContext.headRemoteUrlKey === identity.headRemoteUrlKey &&
      headContext.targetRemoteUrlKey === identity.targetRemoteUrlKey;
    const identity = yield* resolvePrLookupRepositoryIdentity(
      cwd,
      branch,
      identityRemoteName(cached.headContext),
    );
    if (!canVerify(cached.headContext, identity))
      return yield* gitFailure(`Repository identity for ${branch} could not be verified.`);
    if (!sameIdentity(cached.headContext, identity)) {
      yield* Cache.invalidate(prLookupCache, cacheKey);
      cached = yield* Cache.get(prLookupCache, cacheKey);
      const refreshed = yield* resolvePrLookupRepositoryIdentity(
        cwd,
        branch,
        identityRemoteName(cached.headContext),
      );
      if (!canVerify(cached.headContext, refreshed) || !sameIdentity(cached.headContext, refreshed))
        return yield* gitFailure(
          `Repository identity for ${branch} changed during pull request lookup.`,
        );
    }
    const head: LastKnownHead = {
      upstreamRef: details.upstreamRef,
      headBranch: cached.headContext.headBranch,
      remoteName: cached.headContext.remoteName,
      headRemoteUrlKey: cached.headContext.headRemoteUrlKey,
    };
    const latest = cached.latest;
    if (latest === null || cached.host === null) return { pr: null, head };
    // Merged/closed matches on a default branch are reverse-merge history, not its pull request.
    if (
      (branch === details.defaultBranch ||
        (details.defaultBranch === null && (branch === "main" || branch === "master"))) &&
      latest.state !== "open"
    )
      return { pr: null, head };
    return {
      pr: {
        number: latest.number,
        title: latest.title,
        url: latest.url,
        baseRef: latest.baseRefName,
        headRef: latest.headRefName,
        state: latest.state,
        isDraft: latest.isDraft,
        updatedAt: latest.updatedAt,
        closedAt: latest.closedAt,
        mergedAt: latest.mergedAt,
        repositoryKey: pullRequestRepositoryKey(latest.url),
        host: cached.host,
      } satisfies BranchPullRequest,
      head,
    };
  });

  const branchPullRequest: BranchPullRequestLookup["branchPullRequest"] = (input, options) =>
    lookups.withPermits(1)(
      lookupBranchPullRequest(input.cwd, input.branch, options?.refresh === true).pipe(
        Effect.map(
          (result) =>
            result ?? {
              pr: null,
              head: {
                upstreamRef: null,
                headBranch: input.branch,
                remoteName: null,
                headRemoteUrlKey: null,
              },
            },
        ),
      ),
    );

  const currentHead: BranchPullRequestLookup["currentHead"] = Effect.fn("currentHead")(
    function* ({ cwd, branch }) {
      const details = yield* readLookupDetails(cwd, branch);
      if (details === null) return undefined;
      const { headContext } = yield* resolveLookupHeadContext(cwd, details);
      return {
        upstreamRef: details.upstreamRef,
        headBranch: headContext.headBranch,
        remoteName: headContext.remoteName,
        headRemoteUrlKey: headContext.headRemoteUrlKey,
      } satisfies LastKnownHead;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const repositoryKey: BranchPullRequestLookup["repositoryKey"] = Effect.fn("repositoryKey")(
    function* (cwd) {
      const hosting = yield* resolveHostingProvider(cwd, null);
      if (hosting === null) return null;
      const locator = yield* resolveRepository(cwd, hosting.host, hosting.remoteUrl);
      return repositoryKeyFromRemote(`https://${locator.host}/${locator.owner}/${locator.name}`);
    },
    Effect.orElseSucceed(() => null),
  );

  return { branchPullRequest, currentHead, repositoryKey } satisfies BranchPullRequestLookup;
});
