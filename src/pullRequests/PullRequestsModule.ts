/**
 * Pull request state for the Fleet's badges (#792). A watch refreshes every managed isolated
 * workspace's pull requests from GitHub; a change in what a badge shows is recorded as an event,
 * whose commit sends the Fleet its update.
 *
 * Only a Thread with an isolated workspace is looked up, by its workspace branch, in each of the
 * workspace's repos. Its shared descendants work in the same workspace, so the badge is the owner's
 * alone: the rootmost Thread of that workspace. A multi-repo workspace's pull requests stay
 * qualified by their repository.
 *
 * Storage follows t3code's split (commit 73c1866): the verified association and its last
 * successful state are recorded through a command, as `ThreadPullRequestService.ts:428-476`
 * dispatches `thread.pull-request.sync` and `PullRequestSyncReactor.ts:576-588` dispatches only
 * when a field changed; reads go through a separate short-lived cache (`github.ts`). A failed read
 * records nothing, so a badge keeps its last-known state through an outage, a missing `gh`, or a
 * missing login.
 *
 * Deviations from t3code: one watch reads each base repository's open list once per round,
 * instead of a lookup per Thread, and discovers only open pull requests, so a branch name reused
 * for a new workspace never picks up an old merged one. The watch runs in a queue of its own, so a
 * slow `gh` holds back no other effect.
 *
 * When it reads (#798): the watch wakes each minute and reads only the repositories the adaptive
 * cadence says are due (`intervalOf`, `isDue`). A refresh reads at once, past the cadence and the
 * read cache: a Thread's turn end, a tool call that ran `gh pr` or `git push` (the headless
 * Supervisor's driver events), and a manual `pull-requests.refresh`. As t3code's
 * `ThreadPullRequestService.ts` and `PullRequestSyncReactor.ts` (commit 73c1866, lines 905-972)
 * read a Thread's pull requests when its command or run ends, so does regent, for every Thread in
 * the workspace. A burst of refreshes is one read per repository: each adds its workspace to a set
 * the next refresh effect takes whole, and only one refresh effect waits at a time. The watch and
 * the refreshes share one effect queue, so at most one read of a repository is in flight.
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
import { isLive, readThread, type ThreadRow } from "../threads/row.ts";
import { decodeCheckouts } from "../workspaces/providers.ts";
import { type CachedReader, cachedReader, type GitHubReader } from "./github.ts";
import { headIdentity } from "./identity.ts";
import { PULL_REQUESTS_REFRESH, PullRequestsRefresh } from "./operations.ts";
import {
  DISCOVERY_INTERVAL_MS,
  type GitHubPull,
  type HeadIdentity,
  intervalOf,
  isDue,
  keyOf,
  PullRequestView,
  type ReadResult,
  type RepoId,
  refreshed,
  repoKey,
  semanticallyEqual,
  type StoredPullRequest,
  toRecheck,
} from "./pullRequests.ts";
import { storedPullRequests } from "./store.ts";

const PULL_REQUESTS_START = "pull-requests.start";
const PULL_REQUESTS_SYNC = "pull-requests.sync";
const PULL_REQUESTS_WATCH_EFFECT = "pull-requests.watch";
const PULL_REQUESTS_REFRESH_EFFECT = "pull-requests.refresh";

/** The watch's effect queue: not a Thread's, and not the queue of effects that belong to none. */
const WATCH_QUEUE = "pull-requests";
/**
 * How often the watch looks for a repository the cadence says is due: its shortest interval. The
 * read cache keeps a repository's list as long, so a due read just after a refresh costs no call.
 */
const WATCH_INTERVAL = Duration.seconds(60);
/** `gh` calls at once. */
const READ_CONCURRENCY = 2;

const StoredPullRequestSchema = Schema.Struct({
  ...PullRequestView.fields,
  host: Schema.String,
  closedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const PullRequestsSynced = eventDefinition("pull-requests.synced", {
  payload: Schema.Struct({
    /** The owner of the isolated workspace. */
    threadId: Schema.String,
    pullRequests: Schema.Array(StoredPullRequestSchema),
  }),
});

const PullRequestsStart = commandOperation(PULL_REQUESTS_START, {
  payload: Schema.Struct({}),
  result: NoResult,
});

/** The watch's report for one workspace: what it found, against the branch it read. */
const PullRequestsSync = commandOperation(PULL_REQUESTS_SYNC, {
  payload: Schema.Struct({
    branch: Schema.String,
    pullRequests: Schema.Array(StoredPullRequestSchema),
  }),
  result: NoResult,
});

export interface PullRequestsModuleOptions {
  /** Where to read GitHub. Without it, nothing is looked up, as in tests that don't ask. */
  readonly reader?: GitHubReader;
}

type Owner = Pick<
  ThreadRow,
  "thread_id" | "name" | "project" | "workspace_branch" | "workspace_checkouts"
>;

/** A read the cadence did not ask for, so a refresh keeps what is stored for its repository. */
const NOT_READ: ReadResult<never> = { ok: false, reason: "not due" };

/**
 * What a round reads: what the cadence says is due, and for a requested round, at once every repo
 * of the workspaces refreshes asked for.
 */
type Round = "due" | "requested";

export const makePullRequestsModule: (options: PullRequestsModuleOptions) => ModuleFactory =
  Effect.fn("PullRequestsModule.makePullRequestsModule")(function* (options) {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* DaemonEngine;
    const reader = options.reader === undefined ? undefined : yield* cachedReader(options.reader);

    // The cadence's memory, which a restart clears: every repository is then due at once.
    /** When each repository's open list was last read, by `repoKey`. */
    const lastReadAt = new Map<string, number>();
    /** When GitHub says each open pull request last changed, by `repoKey` then number. */
    const updatedAt = new Map<string, ReadonlyMap<number, number>>();
    // The workspaces a refresh asked for, which the next refresh effect takes whole.
    const requested = new Set<string>();
    let requestedAll = false;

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
     * Asks for a refresh of the workspaces `owners` own, or of every one: a refresh effect,
     * unless one that has not yet started will take the request with its set.
     */
    const askRefresh = Effect.fn("PullRequestsModule.askRefresh")(function* (
      owners: ReadonlyArray<string> | "all",
      id: string,
    ) {
      if (reader === undefined) return [];
      if (owners === "all") requestedAll = true;
      else for (const owner of owners) requested.add(owner);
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
      SELECT thread_id, name, project, workspace_branch, workspace_checkouts FROM threads
      WHERE archived_at IS NULL AND workspace_provider IS NOT NULL
        AND workspace_provider != 'shared' AND workspace_state = 'ready'
        AND workspace_branch IS NOT NULL AND workspace_checkouts IS NOT NULL
      ORDER BY created_at, rowid
    `;

    const identitiesOf = (owner: Owner) => {
      let checkouts: ReadonlyArray<{ readonly path: string }>;
      try {
        checkouts = decodeCheckouts(owner.workspace_checkouts);
      } catch {
        return Effect.succeed([] as ReadonlyArray<HeadIdentity>);
      }
      return Effect.forEach(checkouts, (checkout) =>
        headIdentity(checkout.path, owner.workspace_branch!),
      ).pipe(
        Effect.map((found) =>
          found.filter((identity): identity is HeadIdentity => identity !== undefined),
        ),
      );
    };

    /**
     * One round: read the open list of each repository that is due, and in a requested round of
     * every repository of the workspaces asked for, past the cadence and the cache; then record
     * each workspace's change. Every workspace on a repository read takes what the read found.
     */
    const refresh = Effect.fn("PullRequestsModule.refresh")(function* (
      github: CachedReader,
      round: Round,
    ) {
      // An earlier effect of the same burst took every request: nothing is left to read.
      if (round === "requested" && !requestedAll && requested.size === 0) return;
      const now = yield* Clock.currentTimeMillis;
      const found = yield* owners;
      if (found.length === 0) return;
      const stored = yield* storedPullRequests(
        sql,
        found.map((owner) => owner.thread_id),
      );
      const identities = new Map(
        yield* Effect.forEach(
          found,
          (owner) =>
            identitiesOf(owner).pipe(Effect.map((each) => [owner.thread_id, each] as const)),
          { concurrency: 4 },
        ),
      );
      // What was asked for, taken only now, so a request that came while the checkouts were read
      // joins this round's reads instead of queueing another.
      const scope: "due" | "all" | ReadonlySet<string> =
        round === "due" ? "due" : requestedAll ? "all" : new Set(requested);
      if (round === "requested") {
        requestedAll = false;
        requested.clear();
      }
      // Each base repository, with what each workspace on it asks of the cadence.
      const bases = new Map<string, RepoId>();
      const intervals = new Map<string, Array<number | undefined>>();
      const forced = new Set<string>();
      const ask = (base: RepoId, interval: number | undefined, owner: string) => {
        const key = repoKey(base);
        bases.set(key, { host: base.host, repo: base.repo });
        intervals.set(key, [...(intervals.get(key) ?? []), interval]);
        if (scope === "all" || (scope !== "due" && scope.has(owner))) forced.add(key);
      };
      for (const owner of found) {
        const pulls = stored.get(owner.thread_id) ?? [];
        for (const pull of pulls) {
          const changed = updatedAt.get(repoKey(pull))?.get(pull.number);
          ask(pull, intervalOf(pull, changed, now), owner.thread_id);
        }
        // A workspace with no pull request on a repository yet waits for one there.
        for (const identity of identities.get(owner.thread_id) ?? []) {
          const waiting = !pulls.some((pull) => repoKey(pull) === repoKey(identity.base));
          ask(identity.base, waiting ? DISCOVERY_INTERVAL_MS : undefined, owner.thread_id);
        }
      }
      const toRead = [...bases.keys()].filter(
        (key) =>
          forced.has(key) ||
          isDue({ intervals: intervals.get(key) ?? [], lastReadAt: lastReadAt.get(key), now }),
      );
      if (toRead.length === 0) return;
      for (const key of toRead) lastReadAt.set(key, now);
      const lists = new Map(
        yield* Effect.forEach(
          toRead,
          (key) =>
            github
              .openPulls(bases.get(key)!, forced.has(key))
              .pipe(Effect.map((list) => [key, list] as const)),
          { concurrency: READ_CONCURRENCY },
        ),
      );
      for (const [key, list] of lists) {
        if (!list.ok) continue;
        updatedAt.set(
          key,
          new Map(
            list.value.flatMap((pull) =>
              pull.updated_at == null ? [] : [[pull.number, Date.parse(pull.updated_at)] as const],
            ),
          ),
        );
      }
      const openLists = (base: RepoId) => lists.get(repoKey(base)) ?? NOT_READ;
      const failed = [...lists.entries()].filter(([, list]) => !list.ok);
      if (failed.length > 0) {
        yield* Effect.logDebug("Could not read pull requests; badges keep their last state", {
          repos: failed.map(([key, list]) => `${key}: ${list.ok ? "" : list.reason}`),
        });
      }
      for (const owner of found) {
        const before = stored.get(owner.thread_id) ?? [];
        const rechecks = new Map<string, ReadResult<GitHubPull>>(
          yield* Effect.forEach(
            toRecheck(before, openLists),
            (pull) =>
              github
                .pull({ host: pull.host, repo: pull.repo }, pull.number, forced.has(repoKey(pull)))
                .pipe(Effect.map((read) => [keyOf(pull), read] as const)),
            { concurrency: READ_CONCURRENCY },
          ),
        );
        const after = refreshed({
          stored: before,
          identities: identities.get(owner.thread_id) ?? [],
          openLists,
          rechecked: (pull) => rechecks.get(keyOf(pull)),
        });
        // Only a change a badge shows is recorded, so the Fleet hears of nothing else.
        if (semanticallyEqual(before, after)) continue;
        yield* engine
          .dispatch({
            commandId: `pull-requests:sync:${owner.thread_id}:${SecureRandom.uuidV4Unsafe()}`,
            type: PULL_REQUESTS_SYNC,
            threadId: owner.thread_id,
            payload: { branch: owner.workspace_branch!, pullRequests: after },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record a workspace's pull requests", {
                threadId: owner.thread_id,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }
    });

    /** A round that logs its failure: the watch, and each refresh, go on after one. */
    const refreshOrWarn = (round: Round) =>
      (reader === undefined ? Effect.void : refresh(reader, round)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not refresh pull requests", { cause: Cause.pretty(cause) }),
        ),
      );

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
            const targets =
              threadId === undefined && payload.project === undefined
                ? "all"
                : chosen.map((row) => row.thread_id);
            const effects = chosen.length === 0 ? [] : yield* askRefresh(targets, commandId);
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
            // A workspace archived or renamed while the watch read GitHub: the next round reads it.
            if (!isLive(row) || row.workspace_branch !== payload.branch) return {};
            const before = (yield* storedPullRequests(sql, [threadId])).get(threadId) ?? [];
            if (semanticallyEqual(before, payload.pullRequests)) return {};
            yield* stage([
              newEvent(PullRequestsSynced, { threadId, pullRequests: payload.pullRequests }),
            ]);
            return {};
          }),
        ),
      },
      // A Thread's turn end refreshes its workspace's pull requests: it may have opened, pushed
      // to, merged, or closed one, in a harness whose tool calls the Daemon never sees.
      reactions: [
        reaction(TurnEndedEvent, (event) =>
          Effect.gen(function* () {
            if (reader === undefined || event.threadId === undefined) return [];
            const owner = yield* ownerOf(event.threadId);
            if (owner === undefined) return [];
            return yield* askRefresh([owner], `${event.commandId}:${event.sequence}`);
          }),
        ),
      ],
      projectors: [
        projector(PullRequestsSynced, (event) =>
          Effect.gen(function* () {
            const { threadId, pullRequests } = event.payload;
            yield* sql`DELETE FROM pull_requests WHERE thread_id = ${threadId}`;
            for (const pull of pullRequests as ReadonlyArray<StoredPullRequest>) {
              yield* sql`
                INSERT INTO pull_requests (thread_id, host, repo, number, state, url, closed_at)
                VALUES (${threadId}, ${pull.host}, ${pull.repo}, ${pull.number}, ${pull.state},
                        ${pull.url}, ${pull.closedAt ?? null})
              `;
            }
          }),
        ),
      ],
      effects: {
        [PULL_REQUESTS_WATCH_EFFECT]: effect(Schema.Struct({}), {
          processBound: false,
          // A watch that failed would stop for good after its retries: watch on.
          execute: () => refreshOrWarn("due").pipe(Effect.as(again(WATCH_INTERVAL))),
        }),
        [PULL_REQUESTS_REFRESH_EFFECT]: effect(Schema.Struct({}), {
          processBound: false,
          execute: () => refreshOrWarn("requested"),
        }),
      },
      ...(reader === undefined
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
