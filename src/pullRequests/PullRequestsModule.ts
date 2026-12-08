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
 */
import * as Cause from "effect/Cause";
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
  stage,
} from "../engine/Module.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { isLive, readThread, type ThreadRow } from "../threads/row.ts";
import { decodeCheckouts } from "../workspaces/providers.ts";
import { cachedReader, type GitHubReader } from "./github.ts";
import { headIdentity } from "./identity.ts";
import {
  type GitHubPull,
  type HeadIdentity,
  PullRequestView,
  type ReadResult,
  type RepoId,
  refreshed,
  semanticallyEqual,
  type StoredPullRequest,
  toRecheck,
} from "./pullRequests.ts";
import { storedPullRequests } from "./store.ts";

const PULL_REQUESTS_START = "pull-requests.start";
const PULL_REQUESTS_SYNC = "pull-requests.sync";
const PULL_REQUESTS_WATCH_EFFECT = "pull-requests.watch";

/** The watch's effect queue: not a Thread's, and not the queue of effects that belong to none. */
const WATCH_QUEUE = "pull-requests";
/** How often the watch refreshes. The read cache keeps a repository's list as long. */
const WATCH_INTERVAL = Duration.seconds(60);
/** `gh` calls at once. */
const READ_CONCURRENCY = 2;

const StoredPullRequestSchema = Schema.Struct({ ...PullRequestView.fields, host: Schema.String });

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

type Owner = Pick<ThreadRow, "thread_id" | "workspace_branch" | "workspace_checkouts">;

const repoKey = (base: RepoId) => `${base.host}/${base.repo.toLowerCase()}`;

export const makePullRequestsModule: (options: PullRequestsModuleOptions) => ModuleFactory =
  Effect.fn("PullRequestsModule.makePullRequestsModule")(function* (options) {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* DaemonEngine;
    const reader = options.reader === undefined ? undefined : yield* cachedReader(options.reader);

    const watchEffect = (commandId: string): NewEffect => ({
      id: `effect:pull-requests:watch:${commandId}`,
      type: PULL_REQUESTS_WATCH_EFFECT,
      payload: {},
      threadId: WATCH_QUEUE,
    });

    /** Live, ready isolated workspaces with a branch: the Threads that own them. */
    const owners = sql<Owner>`
      SELECT thread_id, workspace_branch, workspace_checkouts FROM threads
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

    /** One round: read every workspace's pull requests, and record each change. */
    const refresh = Effect.fn("PullRequestsModule.refresh")(function* (github: GitHubReader) {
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
      // Each base repository's open list, once, however many workspaces target it.
      const bases = new Map<string, RepoId>();
      for (const each of identities.values()) {
        for (const identity of each) bases.set(repoKey(identity.base), identity.base);
      }
      for (const pulls of stored.values()) {
        for (const pull of pulls) bases.set(repoKey(pull), { host: pull.host, repo: pull.repo });
      }
      const lists = new Map(
        yield* Effect.forEach(
          [...bases.entries()],
          ([key, base]) => github.openPulls(base).pipe(Effect.map((list) => [key, list] as const)),
          { concurrency: READ_CONCURRENCY },
        ),
      );
      const openLists = (base: RepoId) => lists.get(repoKey(base));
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
                .pull({ host: pull.host, repo: pull.repo }, pull.number)
                .pipe(Effect.map((read) => [`${repoKey(pull)}#${pull.number}`, read] as const)),
            { concurrency: READ_CONCURRENCY },
          ),
        );
        const after = refreshed({
          stored: before,
          identities: identities.get(owner.thread_id) ?? [],
          openLists,
          rechecked: (pull) => rechecks.get(`${repoKey(pull)}#${pull.number}`),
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
      projectors: [
        projector(PullRequestsSynced, (event) =>
          Effect.gen(function* () {
            const { threadId, pullRequests } = event.payload;
            yield* sql`DELETE FROM pull_requests WHERE thread_id = ${threadId}`;
            for (const pull of pullRequests as ReadonlyArray<StoredPullRequest>) {
              yield* sql`
                INSERT INTO pull_requests (thread_id, host, repo, number, state, url, synced_at)
                VALUES (${threadId}, ${pull.host}, ${pull.repo}, ${pull.number}, ${pull.state},
                        ${pull.url}, ${event.occurredAt})
              `;
            }
          }),
        ),
      ],
      effects: {
        [PULL_REQUESTS_WATCH_EFFECT]: effect(Schema.Struct({}), {
          processBound: false,
          execute: () =>
            (reader === undefined ? Effect.void : refresh(reader)).pipe(
              // A watch that failed would stop for good after its retries: watch on.
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not refresh pull requests", {
                  cause: Cause.pretty(cause),
                }),
              ),
              Effect.as(again(WATCH_INTERVAL)),
            ),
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
