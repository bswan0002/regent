/**
 * Pull request state for the Fleet's badges (#792, #807): each isolated workspace's branch, in each
 * of its checkouts, has at most one pull request, found and kept fresh as t3code does.
 *
 * Only a Thread with an isolated workspace is looked up. Its shared descendants work in the same
 * workspace, so the badge is the owner's alone: the rootmost Thread of that workspace (#792).
 *
 * Ported from t3code at commit 73c1866 (MIT, see THIRD_PARTY_NOTICES.md):
 * - `apps/server/src/orchestration-v2/ThreadPullRequestService.ts` (`synchronize`, `start`,
 *   `refreshForEvent`): a lookup per branch at start for recently active settled Threads (64, five
 *   attempts each), on a Thread's own events at once, and each minute for Threads in play; a found
 *   pull request must be in the project's repository; one merged or closed before the Thread was
 *   made is not taken; and a result is confirmed against git again before it is saved, with the
 *   saved state it replaces (`expected`).
 * - `apps/server/src/orchestration-v2/noPullRequestRechecks.ts`: which branches with no pull request
 *   a sweep looks up.
 * - `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts`: when a saved pull request is read
 *   again (`isDue`, in `pullRequests.ts`), the `missing` set's slow cadence for a host that answered
 *   not found or cannot be read, a requested refresh past the cadence, a settled Thread's open or
 *   closed pull request read once, and a write only when a field changed.
 *
 * Storage follows t3code's split: the snapshot of each pull request is recorded through a command
 * and outlives a restart; reads go through the lookup's own cache (`branchPullRequest.ts`). A failed
 * read records nothing, so a badge keeps its last-known state through an outage, a missing `gh`, a
 * missing login, or a rate limit, unless git now names another head for the branch.
 *
 * Deviations (ADR-0022): t3code runs discovery and the link sweep as two loops over two records (a
 * branch's pull request, and a Thread's links); regent has only the branch's, so one sweep applies
 * `isDue` to a branch that has one and `noPullRequestRechecks` to a branch that has none, and its
 * read is the branch lookup. regent sweeps whether or not a client is connected, as its Fleet is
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
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { TurnEndedEvent } from "../headless/decisions.ts";
import { ThreadRenamed, ThreadSettled, ThreadUnarchived } from "../threads/ThreadsModule.ts";
import { ThreadUnsettled } from "../threads/unsettled.ts";
import { isInPlay, isLive, isSettled, readThread, type ThreadRow } from "../threads/row.ts";
import { decodeCheckouts } from "../workspaces/providers.ts";
import { WorkspaceReady } from "../workspaces/workspaces.ts";
import {
  type BranchPullRequest,
  type LastKnownHead,
  lastKnownApplies,
  makeBranchPullRequestLookup,
} from "./branchPullRequest.ts";
import { type GhRunner, isUnavailable, makeGitHubApi } from "./github.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import { PULL_REQUESTS_REFRESH, PullRequestsRefresh } from "./operations.ts";
import {
  isDue,
  isPullRequestUrl,
  PullRequestState,
  pullRequestPredatesThread,
  samePullRequest,
  snapshotsEqual,
  type StoredPullRequest,
} from "./pullRequests.ts";
import { parsePullRequestUrl } from "./remotes.ts";
import { PullRequestStateChanged } from "./stateChange.ts";
import { storedPullRequests } from "./store.ts";

const PULL_REQUESTS_START = "pull-requests.start";
const PULL_REQUESTS_SYNC = "pull-requests.sync";
const PULL_REQUESTS_WATCH_EFFECT = "pull-requests.watch";
const PULL_REQUESTS_REFRESH_EFFECT = "pull-requests.refresh";

/** The watch's effect queue: not a Thread's, and not the queue of effects that belong to none. */
const WATCH_QUEUE = "pull-requests";
/** t3code's sweep interval. */
const SWEEP_INTERVAL = Duration.minutes(1);
const BACKFILL_ATTEMPTS = 5;
const BACKFILL_THREADS = 64;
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
  | "thread_id"
  | "name"
  | "project"
  | "workspace_branch"
  | "workspace_checkouts"
  | "settled_at"
  | "archived_at"
  | "created_at"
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
    const lookup =
      options.github === undefined
        ? undefined
        : yield* makeBranchPullRequestLookup(yield* makeGitHubApi(options.github), options.env);

    // The sweep's memory, which a restart clears, as t3code's does.
    const rechecks = makeNoPullRequestRechecks();
    /** When the host last answered for each group, by `Group.key`. */
    const lastSyncedAt = new Map<string, number>();
    /** Groups the host answered not found for, or cannot read: read on the slow cadence. */
    const missing = new Set<string>();
    /** Settled owners the start's backfill still looks up, with the attempts left. */
    const pendingBackfill = new Map<string, number>();
    let backfilled = false;
    /** Owners a Thread event or a refresh asked for, and whether past the read cache. */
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
     * else its nearest ancestor that does, as a shared child works in its parent's workspace.
     */
    const ownerOf = (threadId: string) =>
      sql<{ readonly thread_id: string }>`
        WITH RECURSIVE up(thread_id, parent, provider, depth) AS (
          SELECT thread_id, parent, workspace_provider, 0 FROM threads WHERE thread_id = ${threadId}
          UNION ALL
          SELECT t.thread_id, t.parent, t.workspace_provider, up.depth + 1
          FROM threads t JOIN up ON t.thread_id = up.parent
          WHERE up.depth < 64 AND (up.provider IS NULL OR up.provider = 'shared')
        )
        SELECT thread_id FROM up WHERE provider IS NOT NULL AND provider != 'shared'
        ORDER BY depth LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]?.thread_id));

    /** Live, ready isolated workspaces with a branch: the Threads that own them. */
    const owners = sql<Owner>`
      SELECT thread_id, name, project, workspace_branch, workspace_checkouts, settled_at,
        archived_at, created_at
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

    /** The state the Thread's last record of the pull request at `url` gives it; null without one. */
    const recordedState = (threadId: string, url: string) =>
      sql<{ readonly state: StoredPullRequest["state"] }>`
        SELECT json_extract(payload_json, '$.pullRequest.state') AS state FROM events
        WHERE thread_id = ${threadId} AND event_type = ${PullRequestSynced.name}
          AND json_extract(payload_json, '$.pullRequest.url') = ${url}
        ORDER BY sequence DESC LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]?.state ?? null));

    const finishBackfill = (owner: string): undefined => {
      pendingBackfill.delete(owner);
    };
    const failBackfill = (owner: string): undefined => {
      const remaining = pendingBackfill.get(owner);
      if (remaining === undefined) return;
      if (remaining <= 1) pendingBackfill.delete(owner);
      else pendingBackfill.set(owner, remaining - 1);
    };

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
      const owner = group.owner.thread_id;
      const input = { cwd: group.checkout, branch: group.branch };
      const read = yield* Effect.result(lookup!.branchPullRequest(input, { refresh }));
      if (read._tag === "Failure") {
        const failure = read.failure;
        if (isUnavailable(failure) || failure.reason === "not-found") {
          // Asking again next sweep won't change this: it starts the slow cadence.
          missing.add(group.key);
          lastSyncedAt.set(group.key, now);
        }
        failBackfill(owner);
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
        return finishBackfill(owner);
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
          return failBackfill(owner);
        }
      }
      yield* dispatchSync(group, stored, next, pr?.baseRef ?? null);
      return settle(next !== undefined);
    });

    /**
     * One round. A sweep reads each group in play that is due: a saved pull request by `isDue`, a
     * branch without one by `noPullRequestRechecks`, and the start's backfill at once. A requested
     * round reads every group of the owners asked for, whatever the cadence says.
     */
    const round = Effect.fn("PullRequestsModule.round")(function* (kind: "sweep" | "requested") {
      if (lookup === undefined) return;
      if (kind === "requested" && requested.size === 0) return;
      const now = yield* Clock.currentTimeMillis;
      const found = yield* owners;
      const asked = new Map(requested);
      if (kind === "requested") requested.clear();
      const stored = yield* storedPullRequests(
        sql,
        found.map((owner) => owner.thread_id),
      );
      const storedOf = (group: Group) => stored.get(group.owner.thread_id)?.get(group.checkout);
      const groups = found.flatMap(groupsOf);
      const ownerIds = new Set(found.map((owner) => owner.thread_id));
      for (const owner of pendingBackfill.keys())
        if (!ownerIds.has(owner)) pendingBackfill.delete(owner);

      const reads: Array<{
        readonly group: Group;
        readonly refresh: boolean;
        readonly scheduled: boolean;
      }> = [];
      if (kind === "requested") {
        for (const group of groups) {
          const refresh = asked.get(group.owner.thread_id);
          if (refresh !== undefined) reads.push({ group, refresh, scheduled: false });
        }
      } else {
        const activity = yield* activityOf([...ownerIds]);
        const activityAt = (owner: Owner) => activity.get(owner.thread_id) ?? owner.created_at;
        if (!backfilled) {
          backfilled = true;
          // Nothing records a lookup that found no pull request, so every start repeats this.
          // Only the most recently active settled owners are read; others wait for their events.
          const candidates = found.filter(
            (owner) =>
              isSettled(owner) && groupsOf(owner).some((group) => storedOf(group) === undefined),
          );
          for (const owner of candidates
            .toSorted((left, right) => activityAt(right) - activityAt(left))
            .slice(0, BACKFILL_THREADS))
            pendingBackfill.set(owner.thread_id, BACKFILL_ATTEMPTS);
        }
        const swept = groups.filter(
          (group) => isInPlay(group.owner) || pendingBackfill.has(group.owner.thread_id),
        );
        const scheduled = swept.filter(
          (group) => storedOf(group) === undefined && !pendingBackfill.has(group.owner.thread_id),
        );
        const selected = rechecks.select(
          now,
          scheduled.map((group) => ({ key: group.key, activityAtMs: activityAt(group.owner) })),
        );
        for (const group of swept) {
          const snapshot = storedOf(group);
          const due =
            pendingBackfill.has(group.owner.thread_id) && snapshot === undefined
              ? true
              : snapshot === undefined
                ? selected.has(group.key)
                : isDue({
                    snapshot,
                    lastSyncedAt: lastSyncedAt.get(group.key),
                    missing: missing.has(group.key),
                    now,
                  });
          if (due) reads.push({ group, refresh: false, scheduled: snapshot === undefined });
        }
        const keys = new Set(groups.map((group) => group.key));
        rechecks.retain(keys);
        for (const key of lastSyncedAt.keys()) if (!keys.has(key)) lastSyncedAt.delete(key);
        for (const key of missing) if (!keys.has(key)) missing.delete(key);
      }
      if (reads.length === 0) return;

      const failures = yield* Effect.forEach(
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
      if (owner === undefined) return [];
      return yield* askRefresh([owner], refresh, id);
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
            const effects = yield* askRefresh(
              chosen.map((row) => row.thread_id),
              true,
              commandId,
            );
            return {
              effects,
              result: {
                workspaces: chosen.map((row) => ({ threadId: row.thread_id, name: row.name })),
              },
            };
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
        // sees. t3code reads when a run ends, and when a Thread is unsettled.
        reaction(TurnEndedEvent, (event) =>
          onThreadEvent(event.threadId, true, `${event.commandId}:${event.sequence}`),
        ),
        reaction(ThreadUnsettled, (event) =>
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
        // Settled owners are not swept, so their open or closed pull requests are read once now.
        reaction(ThreadSettled, (event) =>
          Effect.gen(function* () {
            if (lookup === undefined || event.threadId === undefined) return [];
            const unmerged = [
              ...((yield* storedPullRequests(sql, [event.threadId]))
                .get(event.threadId)
                ?.values() ?? []),
            ].some((pull) => pull.state !== "merged");
            return unmerged
              ? yield* askRefresh([event.threadId], true, `${event.commandId}:${event.sequence}`)
              : [];
          }),
        ),
      ],
      projectors: [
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
