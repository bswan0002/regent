/**
 * Pull request state for the Fleet's badges (#792, #807): each isolated workspace's branch, in each
 * of its checkouts, has at most one pull request, found and kept fresh as t3code does.
 *
 * Only a Thread with an isolated workspace is looked up. Its shared descendants work in the same
 * workspace, so the badge is the owner's alone: the rootmost Thread of that workspace (#792).
 *
 * Ported from t3code at commit 73c1866 (MIT, see THIRD_PARTY_NOTICES.md):
 * - `apps/server/src/orchestration-v2/ThreadPullRequestService.ts` (`synchronize`, `start`,
 *   `refreshForEvent`): a lookup per branch on a Thread's own events at once, and each minute; a found
 *   pull request must be in the project's repository; one merged or closed before the Thread was
 *   made is not taken; and a result is confirmed against git again before it is saved, with the
 *   saved state it replaces (`expected`).
 * - `apps/server/src/orchestration-v2/noPullRequestRechecks.ts`: which branches with no pull request
 *   a sweep looks up.
 * - `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts`: when a saved pull request is read
 *   again (`isDue`, in `pullRequests.ts`), the `missing` set's slow cadence for a host that answered
 *   not found or cannot be read, a requested refresh past the cadence, and a write only when a field
 *   changed.
 *
 * Storage follows t3code's split: the snapshot of each pull request is recorded through a command
 * and outlives a restart; reads go through the lookup's own cache (`branchPullRequest.ts`). A failed
 * read records nothing, so a badge keeps its last-known state through an outage, a missing `gh`, a
 * missing login, or a rate limit, unless git now names another head for the branch.
 *
 * A Thread can instead link to one pull request by URL (#948), as a reviewer of someone else's
 * branch does: the link is the Thread's own, read by repository and number with no checkout, and
 * its badge replaces the workspace's on that Thread alone. The sweep reads a link on `isDue`'s
 * cadence, and every requested round reads the links of the Threads asked for.
 *
 * Deviations (ADR-0022): regent has no settled Threads (ADR-0027), so it sweeps every live one, and
 * t3code's backfill of settled ones at start has nothing to do. t3code runs discovery and the link
 * sweep as two loops over two records (a branch's pull request, and a Thread's links); regent has
 * only the branch's, so one sweep applies `isDue` to a branch that has one and
 * `noPullRequestRechecks` to a branch that has none, and its read is the branch lookup. regent sweeps whether or not a client is connected, as its Fleet is
 * read by the TUI, the CLI and the Claude band alike. There are no stacks, watches, tracked
 * repositories, or links made from a shell command's output: an isolated workspace's checkouts take
 * the place of tracked repositories, and a turn end refreshes in place of command matching.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import {
  again,
  command,
  DaemonEngine,
  effect,
  type ModuleFactory,
  type NewEffect,
  projector,
  reaction,
  stage,
} from "../engine/Module.ts";
import { CommandRejected } from "../engine/Module.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { TurnEndedEvent } from "../headless/decisions.ts";
import { ThreadRenamed, ThreadUnarchived } from "../threads/ThreadsModule.ts";
import { isLive, readThread, type ThreadRow } from "../threads/row.ts";
import { decodeCheckouts } from "../workspaces/providers.ts";
import { workspaceOwner, WorkspaceReady } from "../workspaces/workspaces.ts";
import {
  type BranchPullRequest,
  type LastKnownHead,
  lastKnownApplies,
  makeBranchPullRequestLookup,
} from "./branchPullRequest.ts";
import { type GhRunner, type GitHubFailure, isUnavailable, makeGitHubApi } from "./github.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import {
  PULL_REQUESTS_LINK,
  PULL_REQUESTS_REFRESH,
  PullRequestsLink,
  PullRequestsRefresh,
} from "./operations.ts";
import {
  isDue,
  linkOf,
  isPullRequestUrl,
  PullRequestState,
  pullRequestPredatesThread,
  samePullRequest,
  snapshotsEqual,
  type StoredPullRequest,
} from "./pullRequests.ts";
import { parsePullRequestUrl } from "./remotes.ts";
import { PullRequestStateChanged } from "./stateChange.ts";
import {
  type LinkRow,
  type LinkSnapshot,
  pullRequestLinks,
  snapshotOfLink,
  storedPullRequests,
} from "./store.ts";

const PULL_REQUESTS_START = "pull-requests.start";
const PULL_REQUESTS_SYNC = "pull-requests.sync";
const PULL_REQUESTS_LINK_SYNC = "pull-requests.link-sync";
const PULL_REQUESTS_WATCH_EFFECT = "pull-requests.watch";
const PULL_REQUESTS_REFRESH_EFFECT = "pull-requests.refresh";

/** The watch's effect queue: not a Thread's, and not the queue of effects that belong to none. */
const WATCH_QUEUE = "pull-requests";
/** t3code's sweep interval. */
const SWEEP_INTERVAL = Duration.minutes(1);
const LOOKUP_CONCURRENCY = 4;

const StoredPullRequestSchema = Schema.Struct({
  checkout: Schema.String,
  host: Schema.String,
  repo: Schema.String,
  number: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  state: PullRequestState,
  updatedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  mergedAt: Schema.NullOr(Schema.String),
  upstreamRef: Schema.NullOr(Schema.String),
  headBranch: Schema.String,
  remoteName: Schema.NullOr(Schema.String),
  headRemoteUrlKey: Schema.NullOr(Schema.String),
});

/** One checkout's pull request changed: found, read again, replaced, or gone (`null`). */
const PullRequestSynced = eventDefinition("pull-requests.synced", {
  payload: Schema.Struct({
    /** The owner of the isolated workspace. */
    threadId: Schema.String,
    checkout: Schema.String,
    pullRequest: Schema.NullOr(StoredPullRequestSchema),
  }),
});

const PullRequestLinkSchema = Schema.Struct({
  host: Schema.String,
  repo: Schema.String,
  number: Schema.Number,
  url: Schema.String,
});

const LinkSnapshotSchema = Schema.Struct({
  title: Schema.String,
  state: PullRequestState,
  updatedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  mergedAt: Schema.NullOr(Schema.String),
});

/** A Thread linked to a pull request by URL, or unlinked (`null`) (#948). */
const PullRequestLinked = eventDefinition("pull-requests.linked", {
  payload: Schema.Struct({
    threadId: Schema.String,
    link: Schema.NullOr(PullRequestLinkSchema),
  }),
});

/** A read of a Thread's linked pull request changed what it last found. */
const PullRequestLinkSynced = eventDefinition("pull-requests.link-synced", {
  payload: Schema.Struct({
    threadId: Schema.String,
    url: Schema.String,
    snapshot: LinkSnapshotSchema,
  }),
});

/** The sweep's report for one link, with the snapshot it read over (`expected`). */
const PullRequestsLinkSync = commandOperation(PULL_REQUESTS_LINK_SYNC, {
  payload: Schema.Struct({
    url: Schema.String,
    expected: Schema.NullOr(LinkSnapshotSchema),
    snapshot: LinkSnapshotSchema,
  }),
  result: NoResult,
});

const linkSnapshotsEqual = (a: LinkSnapshot | undefined, b: LinkSnapshot | undefined) =>
  a === undefined || b === undefined
    ? a === b
    : a.title === b.title &&
      a.state === b.state &&
      a.updatedAt === b.updatedAt &&
      a.closedAt === b.closedAt &&
      a.mergedAt === b.mergedAt;

/** What `isDue` reads of a link not yet read: only its missing cadence applies. */
const UNREAD = { state: "open", updatedAt: null, closedAt: null, mergedAt: null } as const;

/** The `missing`, `lastSyncedAt`, and `requested` key of a Thread's link. */
const linkKey = (threadId: string) => `link:${threadId}`;

const PullRequestsStart = commandOperation(PULL_REQUESTS_START, {
  payload: Schema.Struct({}),
  result: NoResult,
});

/**
 * The sweep's report for one checkout: what it found against the branch it read, and the snapshot
 * it read over (`expected`), so a write that raced another is dropped.
 */
const PullRequestsSync = commandOperation(PULL_REQUESTS_SYNC, {
  payload: Schema.Struct({
    branch: Schema.String,
    checkout: Schema.String,
    expected: Schema.NullOr(StoredPullRequestSchema),
    pullRequest: Schema.NullOr(StoredPullRequestSchema),
    /** The branch it merges into, for the hook (`stateChange.ts`); null without a pull request. */
    baseBranch: Schema.NullOr(Schema.String),
  }),
  result: NoResult,
});

export interface PullRequestsModuleOptions {
  /** How to run `gh`. Without it, nothing is looked up, as in tests that don't ask. */
  readonly github?: GhRunner;
  /** The environment `GH_REPO` and `GH_HOST` are read from. Defaults to the Daemon's. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

type Owner = Pick<
  ThreadRow,
  "thread_id" | "name" | "project" | "workspace_branch" | "workspace_checkouts" | "created_at"
>;

interface Group {
  readonly key: string;
  readonly owner: Owner;
  readonly checkout: string;
  readonly branch: string;
}

const snapshotOf = (
  checkout: string,
  pr: BranchPullRequest,
  head: LastKnownHead,
): StoredPullRequest | undefined => {
  const parsed = parsePullRequestUrl(pr.url);
  // The link must be the pull request's own page on the host that answered.
  if (parsed === null || parsed.host !== pr.host || !isPullRequestUrl(pr.url)) return undefined;
  return {
    checkout,
    host: pr.host,
    repo: `${parsed.owner}/${parsed.name}`,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: pr.state === "open" ? (pr.isDraft ? "draft" : "open") : pr.state,
    updatedAt: pr.updatedAt,
    closedAt: pr.closedAt,
    mergedAt: pr.mergedAt,
    upstreamRef: head.upstreamRef,
    headBranch: head.headBranch,
    remoteName: head.remoteName,
    headRemoteUrlKey: head.headRemoteUrlKey,
  };
};

export const makePullRequestsModule: (options: PullRequestsModuleOptions) => ModuleFactory =
  Effect.fn("PullRequestsModule.makePullRequestsModule")(function* (options) {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* DaemonEngine;
    const api = options.github === undefined ? undefined : yield* makeGitHubApi(options.github);
    const lookup =
      api === undefined ? undefined : yield* makeBranchPullRequestLookup(api, options.env);

    // The sweep's memory, which a restart clears, as t3code's does.
    const rechecks = makeNoPullRequestRechecks();
    /** When the host last answered for each group, by `Group.key`. */
    const lastSyncedAt = new Map<string, number>();
    /** Groups the host answered not found for, or cannot read: read on the slow cadence. */
    const missing = new Set<string>();
    /**
     * Owners a Thread event or a refresh asked for, and whether past the read cache; and, by
     * `linkKey`, linked Threads.
     */
    const requested = new Map<string, boolean>();

    const watchEffect = (commandId: string): NewEffect => ({
      id: `effect:pull-requests:watch:${commandId}`,
      type: PULL_REQUESTS_WATCH_EFFECT,
      payload: {},
      threadId: WATCH_QUEUE,
    });

    const refreshEffect = (id: string): NewEffect => ({
      id: `effect:pull-requests:refresh:${id}`,
      type: PULL_REQUESTS_REFRESH_EFFECT,
      payload: {},
      threadId: WATCH_QUEUE,
    });

    /**
     * Asks for a lookup of the workspaces `owners` own, `refresh` past the read cache: a refresh
     * effect, unless one that has not yet started will take the request with its set. At most one
     * request waits per owner, as t3code's `queuedThreadRequests`.
     */
    const askRefresh = Effect.fn("PullRequestsModule.askRefresh")(function* (
      owners: ReadonlyArray<string>,
      refresh: boolean,
      id: string,
    ) {
      if (lookup === undefined || owners.length === 0) return [];
      for (const owner of owners) requested.set(owner, (requested.get(owner) ?? false) || refresh);
      const waiting = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM effect_outbox
        WHERE effect_type = ${PULL_REQUESTS_REFRESH_EFFECT} AND status = 'pending'
        LIMIT 1
      `;
      return waiting.length === 0 ? [refreshEffect(id)] : [];
    });

    /**
     * The Thread that owns the workspace `threadId` works in: itself if it has an isolated one,
     * else the one whose isolated workspace is its directory. Not its nearest ancestor with one: a
     * moved Thread (#850) still works where it did.
     */
    const ownerOf = Effect.fn("PullRequestsModule.ownerOf")(function* (threadId: string) {
      const row = yield* readThread(sql, threadId);
      if (row === undefined) return undefined;
      if (row.workspace_provider !== null && row.workspace_provider !== "shared") return threadId;
      return (yield* workspaceOwner(sql, row.cwd, threadId))?.thread_id;
    });

    /** Live, ready isolated workspaces with a branch: the Threads that own them. */
    const owners = sql<Owner>`
      SELECT thread_id, name, project, workspace_branch, workspace_checkouts, created_at
      FROM threads
      WHERE archived_at IS NULL AND workspace_provider IS NOT NULL
        AND workspace_provider != 'shared' AND workspace_state = 'ready'
        AND workspace_branch IS NOT NULL AND workspace_checkouts IS NOT NULL
      ORDER BY created_at, rowid
    `;

    /** When each owner last did anything: its latest event, as t3code's `updatedAt`. */
    const activityOf = (ids: ReadonlyArray<string>) =>
      (ids.length === 0
        ? Effect.succeed([] as ReadonlyArray<{ thread_id: string; occurred_at: number }>)
        : sql<{ readonly thread_id: string; readonly occurred_at: number }>`
            SELECT thread_id, occurred_at FROM events WHERE sequence IN (
              SELECT MAX(sequence) FROM events WHERE ${sql.in("thread_id", ids)} GROUP BY thread_id
            )
          `
      ).pipe(Effect.map((rows) => new Map(rows.map((row) => [row.thread_id, row.occurred_at]))));

    const groupsOf = (owner: Owner): ReadonlyArray<Group> => {
      try {
        return decodeCheckouts(owner.workspace_checkouts).map((checkout) => ({
          key: JSON.stringify([owner.thread_id, checkout.path, owner.workspace_branch]),
          owner,
          checkout: checkout.path,
          branch: owner.workspace_branch!,
        }));
      } catch {
        return [];
      }
    };

    /** A Thread's own link, if it has one, as a refresh asks for it. */
    const linkedOf = (threadIds: ReadonlyArray<string>) =>
      pullRequestLinks(sql, threadIds).pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));

    /**
     * Reads a Thread's linked pull request by number and, when it changed anything, records it.
     * A failed read records nothing, so the badge keeps its last state; a link is never dropped.
     */
    const syncLink = Effect.fn("PullRequestsModule.syncLink")(function* (
      row: LinkRow,
      now: number,
    ) {
      const key = linkKey(row.thread_id);
      const [owner, name] = row.repo.split("/") as [string, string];
      const read = yield* Effect.result(
        api!.byNumber({ locator: { host: row.host, owner, name }, number: row.number }),
      );
      lastSyncedAt.set(key, now);
      if (read._tag === "Failure") {
        const failure = read.failure;
        if (isUnavailable(failure) || failure.reason === "not-found") missing.add(key);
        return failure;
      }
      missing.delete(key);
      const pr = read.success;
      const snapshot: LinkSnapshot = {
        title: pr.title,
        state: pr.state === "open" ? (pr.isDraft ? "draft" : "open") : pr.state,
        updatedAt: pr.updatedAt,
        closedAt: pr.closedAt,
        mergedAt: pr.mergedAt,
      };
      const expected = snapshotOfLink(row);
      if (linkSnapshotsEqual(expected, snapshot)) return undefined;
      yield* engine.dispatch({
        commandId: `pull-requests:link-sync:${row.thread_id}:${SecureRandom.uuidV4Unsafe()}`,
        type: PULL_REQUESTS_LINK_SYNC,
        threadId: row.thread_id,
        payload: { url: row.url, expected: expected ?? null, snapshot },
      });
      return undefined;
    });

    /** The state the Thread's last record of the pull request at `url` gives it; null without one. */
    const recordedState = (threadId: string, url: string) =>
      sql<{ readonly state: StoredPullRequest["state"] }>`
        SELECT json_extract(payload_json, '$.pullRequest.state') AS state FROM events
        WHERE thread_id = ${threadId} AND event_type = ${PullRequestSynced.name}
          AND json_extract(payload_json, '$.pullRequest.url') = ${url}
        ORDER BY sequence DESC LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]?.state ?? null));

    const dispatchSync = (
      group: Group,
      expected: StoredPullRequest | undefined,
      next: StoredPullRequest | undefined,
      baseBranch: string | null,
    ) =>
      engine.dispatch({
        commandId: `pull-requests:sync:${group.owner.thread_id}:${SecureRandom.uuidV4Unsafe()}`,
        type: PULL_REQUESTS_SYNC,
        threadId: group.owner.thread_id,
        payload: {
          branch: group.branch,
          checkout: group.checkout,
          expected: expected ?? null,
          pullRequest: next ?? null,
          baseBranch,
        },
      });

    /** One group's lookup and, when it changed anything, its sync. Failures are reported, not raised. */
    const syncGroup = Effect.fn("PullRequestsModule.syncGroup")(function* (
      group: Group,
      stored: StoredPullRequest | undefined,
      refresh: boolean,
      scheduled: boolean,
      now: number,
    ) {
      const input = { cwd: group.checkout, branch: group.branch };
      const read = yield* Effect.result(lookup!.branchPullRequest(input, { refresh }));
      if (read._tag === "Failure") {
        const failure = read.failure;
        if (isUnavailable(failure) || failure.reason === "not-found") {
          // Asking again next sweep won't change this: it starts the slow cadence.
          missing.add(group.key);
          lastSyncedAt.set(group.key, now);
        }
        // A last-known result is reused only while git names the same head for the branch.
        if (stored !== undefined) {
          const current = yield* lookup!.currentHead(input);
          if (current !== undefined && !lastKnownApplies(stored, current))
            yield* dispatchSync(group, stored, undefined, null);
        }
        return failure;
      }
      const { pr, head } = read.success;
      // Recorded as found only when a pull request is kept: one refused below stays on the
      // no-pull-request budget.
      const settle = (found: boolean) => {
        if (scheduled) rechecks.record(group.key, now, found);
        return undefined;
      };
      missing.delete(group.key);
      lastSyncedAt.set(group.key, now);
      if (pr !== null) {
        const project = yield* lookup!.repositoryKey(group.checkout);
        if (project === null || pr.repositoryKey !== project) return settle(false);
      }
      let next = pr === null ? undefined : snapshotOf(group.checkout, pr, head);
      if (pr !== null && next === undefined) return settle(false);
      // Only a new association is refused: a workspace keeps a pull request it already saved.
      if (
        next !== undefined &&
        pullRequestPredatesThread(next, group.owner.created_at) &&
        !samePullRequest(stored, next)
      )
        next = undefined;
      if (snapshotsEqual(stored, next)) return settle(next !== undefined);
      // A found pull request is confirmed against git as it is now before it is saved.
      if (pr !== null && next !== undefined) {
        const current = yield* Effect.result(lookup!.branchPullRequest(input));
        const project = yield* lookup!.repositoryKey(group.checkout);
        const confirmed = current._tag === "Success" ? current.success.pr : null;
        if (
          confirmed === null ||
          confirmed.number !== pr.number ||
          confirmed.url !== pr.url ||
          confirmed.state !== pr.state ||
          confirmed.repositoryKey !== pr.repositoryKey ||
          confirmed.repositoryKey !== project
        ) {
          if (scheduled) rechecks.record(group.key, now, false);
          return undefined;
        }
      }
      yield* dispatchSync(group, stored, next, pr?.baseRef ?? null);
      return settle(next !== undefined);
    });

    /**
     * One round. A sweep reads each group that is due: a saved pull request by `isDue`, and a
     * branch without one by `noPullRequestRechecks`. A requested
     * round reads every group of the owners asked for, whatever the cadence says.
     */
    const round = Effect.fn("PullRequestsModule.round")(function* (kind: "sweep" | "requested") {
      if (lookup === undefined) return;
      if (kind === "requested" && requested.size === 0) return;
      const now = yield* Clock.currentTimeMillis;
      const found = yield* owners;
      const asked = new Map(requested);
      if (kind === "requested") requested.clear();
      const ownerIds = found.map((owner) => owner.thread_id);
      const stored = yield* storedPullRequests(sql, ownerIds);
      const storedOf = (group: Group) => stored.get(group.owner.thread_id)?.get(group.checkout);
      const groups = found.flatMap(groupsOf);

      const links = yield* pullRequestLinks(sql);
      const reads: Array<{
        readonly group: Group;
        readonly refresh: boolean;
        readonly scheduled: boolean;
      }> = [];
      const linkReads: Array<LinkRow> = [];
      if (kind === "requested") {
        for (const group of groups) {
          const refresh = asked.get(group.owner.thread_id);
          if (refresh !== undefined) reads.push({ group, refresh, scheduled: false });
        }
        for (const link of links) if (asked.has(linkKey(link.thread_id))) linkReads.push(link);
      } else {
        const activity = yield* activityOf(ownerIds);
        const activityAt = (owner: Owner) => activity.get(owner.thread_id) ?? owner.created_at;
        const scheduled = groups.filter((group) => storedOf(group) === undefined);
        const selected = rechecks.select(
          now,
          scheduled.map((group) => ({ key: group.key, activityAtMs: activityAt(group.owner) })),
        );
        for (const group of groups) {
          const snapshot = storedOf(group);
          const due =
            snapshot === undefined
              ? selected.has(group.key)
              : isDue({
                  snapshot,
                  lastSyncedAt: lastSyncedAt.get(group.key),
                  missing: missing.has(group.key),
                  now,
                });
          if (due) reads.push({ group, refresh: false, scheduled: snapshot === undefined });
        }
        for (const link of links) {
          const key = linkKey(link.thread_id);
          const snapshot = snapshotOfLink(link);
          const isMissing = missing.has(key);
          // One not yet read is read each sweep, until the host cannot answer for it: then on
          // the missing cadence, which reads no snapshot.
          const due =
            snapshot === undefined && !isMissing
              ? true
              : isDue({
                  snapshot: snapshot ?? UNREAD,
                  lastSyncedAt: lastSyncedAt.get(key),
                  missing: isMissing,
                  now,
                });
          if (due) linkReads.push(link);
        }
        const keys = new Set([
          ...groups.map((group) => group.key),
          ...links.map((link) => linkKey(link.thread_id)),
        ]);
        rechecks.retain(new Set(groups.map((group) => group.key)));
        for (const key of lastSyncedAt.keys()) if (!keys.has(key)) lastSyncedAt.delete(key);
        for (const key of missing) if (!keys.has(key)) missing.delete(key);
      }
      if (reads.length === 0 && linkReads.length === 0) return;

      const linkFailures = yield* Effect.forEach(
        linkReads,
        (link) =>
          syncLink(link, now).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not refresh a Thread's linked pull request", {
                threadId: link.thread_id,
                url: link.url,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(undefined)),
            ),
          ),
        { concurrency: LOOKUP_CONCURRENCY },
      );
      const groupFailures = yield* Effect.forEach(
        reads,
        ({ group, refresh, scheduled }) =>
          syncGroup(group, storedOf(group), refresh, scheduled, now).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not refresh a workspace's pull request", {
                threadId: group.owner.thread_id,
                checkout: group.checkout,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(undefined)),
            ),
          ),
        { concurrency: LOOKUP_CONCURRENCY },
      );
      // One line per reason, as t3code's sweep logs its skips.
      const failures: ReadonlyArray<GitHubFailure | undefined> = [
        ...groupFailures,
        ...linkFailures,
      ];
      const skips = new Map<string, number>();
      for (const failure of failures) {
        if (failure === undefined) continue;
        const reason = failure.detail;
        skips.set(reason, (skips.get(reason) ?? 0) + 1);
      }
      for (const [reason, count] of skips)
        yield* Effect.logWarning("Could not read pull requests; badges keep their last state", {
          count,
          reason,
        });
    });

    /** A round that logs its failure: the watch, and each refresh, go on after one. */
    const roundOrWarn = (kind: "sweep" | "requested") =>
      round(kind).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not refresh pull requests", { cause: Cause.pretty(cause) }),
        ),
      );

    /** A Thread event that asks for its workspace's lookup, `refresh` past the read cache. */
    const onThreadEvent = Effect.fn("onThreadEvent")(function* (
      threadId: string | undefined,
      refresh: boolean,
      id: string,
    ) {
      if (lookup === undefined || threadId === undefined) return [];
      const owner = yield* ownerOf(threadId);
      const linked = yield* linkedOf([threadId]);
      return yield* askRefresh(
        [...(owner === undefined ? [] : [owner]), ...linked.map(linkKey)],
        refresh,
        id,
      );
    });

    return {
      name: "pull-requests",
      commands: {
        [PULL_REQUESTS_START]: command(PullRequestsStart, ({ commandId }) =>
          Effect.gen(function* () {
            const running = yield* sql<{ readonly effect_id: string }>`
              SELECT effect_id FROM effect_outbox
              WHERE effect_type = ${PULL_REQUESTS_WATCH_EFFECT}
                AND status IN ('pending', 'running')
              LIMIT 1
            `;
            return { effects: running.length === 0 ? [watchEffect(commandId)] : [] };
          }),
        ),
        [PULL_REQUESTS_REFRESH]: command(PullRequestsRefresh, ({ commandId, threadId, payload }) =>
          Effect.gen(function* () {
            const live = yield* owners;
            const owner = threadId === undefined ? undefined : yield* ownerOf(threadId);
            const chosen = live.filter((row) =>
              threadId !== undefined
                ? row.thread_id === owner
                : payload.project === undefined || row.project === payload.project,
            );
            const links = (yield* pullRequestLinks(sql)).filter((row) =>
              threadId !== undefined
                ? row.thread_id === threadId
                : payload.project === undefined || row.project === payload.project,
            );
            const effects = yield* askRefresh(
              [
                ...chosen.map((row) => row.thread_id),
                ...links.map((row) => linkKey(row.thread_id)),
              ],
              true,
              commandId,
            );
            return {
              effects,
              result: {
                workspaces: chosen.map((row) => ({ threadId: row.thread_id, name: row.name })),
                links: links.map((row) => ({
                  threadId: row.thread_id,
                  name: row.name,
                  url: row.url,
                })),
              },
            };
          }),
        ),
        [PULL_REQUESTS_LINK]: command(PullRequestsLink, ({ commandId, threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined)
              return yield* new CommandRejected({
                reason: "Name the Thread to link a pull request to.",
              });
            const row = yield* readThread(sql, threadId);
            if (row === undefined)
              return yield* new CommandRejected({ reason: `No Thread ${threadId}.` });
            const link = payload.url === null ? null : linkOf(payload.url);
            if (link === undefined)
              return yield* new CommandRejected({
                reason: `${payload.url} is not a pull request's URL: give one such as https://github.com/OWNER/REPO/pull/123.`,
              });
            const before = (yield* pullRequestLinks(sql, [threadId]))[0];
            const view =
              link === null ? null : { repo: link.repo, number: link.number, url: link.url };
            if (link === null ? before === undefined : before?.url === link.url)
              return { result: { link: view, changed: false } };
            yield* stage([newEvent(PullRequestLinked, { threadId, link })]);
            const effects =
              link === null ? [] : yield* askRefresh([linkKey(threadId)], true, commandId);
            return { effects, result: { link: view, changed: true } };
          }),
        ),
        [PULL_REQUESTS_LINK_SYNC]: command(PullRequestsLinkSync, ({ threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const row = (yield* pullRequestLinks(sql, [threadId]))[0];
            // Relinked or unlinked while the sweep read GitHub: its answer is for another link.
            if (row === undefined || row.url !== payload.url) return {};
            const before = snapshotOfLink(row);
            const expected = payload.expected ?? undefined;
            if (
              !linkSnapshotsEqual(before, expected) ||
              linkSnapshotsEqual(before, payload.snapshot)
            )
              return {};
            yield* stage([
              newEvent(PullRequestLinkSynced, {
                threadId,
                url: payload.url,
                snapshot: payload.snapshot,
              }),
            ]);
            return {};
          }),
        ),
        [PULL_REQUESTS_SYNC]: command(PullRequestsSync, ({ threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const row = yield* readThread(sql, threadId);
            // A workspace archived or renamed while the sweep read GitHub: the next round reads it.
            if (!isLive(row) || row.workspace_branch !== payload.branch) return {};
            const checkouts = (() => {
              try {
                return decodeCheckouts(row.workspace_checkouts);
              } catch {
                return [];
              }
            })();
            if (!checkouts.some((checkout) => checkout.path === payload.checkout)) return {};
            const before = (yield* storedPullRequests(sql, [threadId]))
              .get(threadId)
              ?.get(payload.checkout);
            const expected = payload.expected ?? undefined;
            const next = payload.pullRequest ?? undefined;
            // Another write landed since the sweep read: its answer is stale.
            if (!snapshotsEqual(before, expected) || snapshotsEqual(before, next)) return {};
            const synced = newEvent(PullRequestSynced, {
              threadId,
              checkout: payload.checkout,
              pullRequest: payload.pullRequest,
            });
            const previousState =
              next === undefined ? null : yield* recordedState(threadId, next.url);
            if (next === undefined || payload.baseBranch === null || next.state === previousState) {
              yield* stage([synced]);
              return {};
            }
            const { repo, number, url, title, state, headBranch } = next;
            const { baseBranch } = payload;
            yield* stage([
              synced,
              newEvent(PullRequestStateChanged, {
                threadId,
                pullRequest: {
                  repo,
                  number,
                  url,
                  title,
                  state,
                  previousState,
                  headBranch,
                  baseBranch,
                },
              }),
            ]);
            return {};
          }),
        ),
      },
      reactions: [
        // A Thread's turn end reads its workspace's pull requests past the read cache: it may have
        // opened, pushed to, merged, or closed one, in a harness whose tool calls the Daemon never
        // sees. t3code reads when a run ends.
        reaction(TurnEndedEvent, (event) =>
          onThreadEvent(event.threadId, true, `${event.commandId}:${event.sequence}`),
        ),
        // A workspace made or restored, or a Thread unarchived or renamed, is read through the cache.
        reaction(WorkspaceReady, (event) =>
          onThreadEvent(event.payload.threadId, false, `${event.commandId}:${event.sequence}`),
        ),
        reaction(ThreadUnarchived, (event) =>
          onThreadEvent(event.threadId, false, `${event.commandId}:${event.sequence}`),
        ),
        reaction(ThreadRenamed, (event) =>
          onThreadEvent(event.threadId, false, `${event.commandId}:${event.sequence}`),
        ),
      ],
      projectors: [
        projector(PullRequestLinked, (event) =>
          Effect.gen(function* () {
            const { threadId, link } = event.payload;
            yield* sql`DELETE FROM pull_request_links WHERE thread_id = ${threadId}`;
            if (link === null) return;
            yield* sql`
              INSERT INTO pull_request_links (thread_id, host, repo, number, url)
              VALUES (${threadId}, ${link.host}, ${link.repo}, ${link.number}, ${link.url})
            `;
          }),
        ),
        projector(PullRequestLinkSynced, (event) =>
          Effect.gen(function* () {
            const { threadId, url, snapshot } = event.payload;
            yield* sql`
              UPDATE pull_request_links SET
                title = ${snapshot.title}, state = ${snapshot.state},
                updated_at = ${snapshot.updatedAt}, closed_at = ${snapshot.closedAt},
                merged_at = ${snapshot.mergedAt}
              WHERE thread_id = ${threadId} AND url = ${url}
            `;
          }),
        ),
        projector(PullRequestSynced, (event) =>
          Effect.gen(function* () {
            const { threadId, checkout, pullRequest: pull } = event.payload;
            yield* sql`DELETE FROM pull_requests WHERE thread_id = ${threadId} AND checkout = ${checkout}`;
            if (pull === null) return;
            yield* sql`
              INSERT INTO pull_requests (
                thread_id, checkout, host, repo, number, url, title, state, updated_at, closed_at,
                merged_at, upstream_ref, head_branch, remote_name, head_remote_url_key
              ) VALUES (
                ${threadId}, ${checkout}, ${pull.host}, ${pull.repo}, ${pull.number}, ${pull.url},
                ${pull.title}, ${pull.state}, ${pull.updatedAt}, ${pull.closedAt}, ${pull.mergedAt},
                ${pull.upstreamRef}, ${pull.headBranch}, ${pull.remoteName}, ${pull.headRemoteUrlKey}
              )
            `;
          }),
        ),
      ],
      effects: {
        [PULL_REQUESTS_WATCH_EFFECT]: effect(Schema.Struct({}), {
          processBound: false,
          // A watch that failed would stop for good after its retries: watch on.
          execute: () => roundOrWarn("sweep").pipe(Effect.as(again(SWEEP_INTERVAL))),
        }),
        [PULL_REQUESTS_REFRESH_EFFECT]: effect(Schema.Struct({}), {
          processBound: false,
          execute: () => roundOrWarn("requested"),
        }),
      },
      ...(lookup === undefined
        ? {}
        : {
            recover: Effect.suspend(() =>
              engine.dispatch({
                commandId: `pull-requests:start:${SecureRandom.uuidV4Unsafe()}`,
                type: PULL_REQUESTS_START,
                payload: {},
              }),
            ).pipe(
              Effect.asVoid,
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not start the pull request watch", {
                  cause: Cause.pretty(cause),
                }),
              ),
            ),
          }),
    };
  });
