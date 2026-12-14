/**
 * Isolated workspaces (#53; #44, "workspace providers" and "workspace cleanup"): the effects that
 * create and clean up workspaces through the provider port, the commands they report back with,
 * `regent workspace rm`, and the stream clients wait on. See `workspaces.ts` for the lifecycle.
 *
 * Workspace commands and git runs are serialized per project root with a 10-minute timeout, as
 * t3code's `TaskFolders` serializes layout commands (`layoutLocks`, `LAYOUT_COMMAND_TIMEOUT_MS`,
 * `apps/server/src/workspace/TaskFolders.ts`, commit 73c1866), so concurrent creates never race
 * in one repo.
 *
 * A Thread whose workspace could not be made, at its birth or on its unarchive (#566), is
 * archived by `workspace.created` through the archive cascade `regent archive` runs
 * (`threads/archive.ts`, #620), in the transaction that records the failure and under the
 * subtree's locks: while its workspace was being made, it could be sent Messages, asked
 * questions, and given children. The Request it was born to serve fails first
 * (`failUnstartedRequests`) with the workspace's reason, told to its requester only in an `all`
 * batch, since the requester learns of it from the create itself (#149); the cascade ends the
 * rest as an archive does.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import * as Config from "../config/Config.ts";
import * as KeyedLock from "../engine/KeyedLock.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { WorkspaceFind, WorkspacePaths, WorkspaceRemove, WorkspaceSettled } from "./operations.ts";
import { makePathSearch } from "./pathSearch.ts";
import {
  command,
  CommandRejected,
  DaemonEngine,
  effect,
  type ModuleFactory,
  projector,
  query,
  stage,
  stream,
} from "../engine/Module.ts";
import { isEvent, newEvent } from "../engine/Event.ts";
import * as Phase from "../attach/phase.ts";
import { failUnstartedRequests, openIncoming, sendRequest } from "../requests/requests.ts";
import { isThreadId, parseAddress, qualifiedName } from "../threads/vocabulary.ts";
import { isArchived, isLive, readThread, type ThreadRow } from "../threads/row.ts";
import {
  archiveOrder,
  archiveSubtree,
  endDescendantAttaches,
  subtreeLocks,
} from "../threads/archive.ts";
import {
  anyOnDisk,
  Checkout,
  createWorkspace,
  decodeCheckouts,
  discoverCheckouts,
  inspectWorkspace,
  removeWorkspace,
  restoreWorkspace,
  WORKSPACE_TIMEOUT_MS,
  WorkspacePlan,
} from "./providers.ts";
import { resolveWorkspaceSettings, type WorkspaceSettings } from "./workspaceConfig.ts";
import {
  cleanupEffect,
  createEffect,
  isSettled,
  keptCause,
  stillWorkingIn,
  removable,
  WORKSPACE_CLEANED,
  WORKSPACE_BEGIN,
  WORKSPACE_CLEANUP_EFFECT,
  WORKSPACE_CREATE_EFFECT,
  WORKSPACE_CREATED,
  WORKSPACE_EVENTS,
  WORKSPACE_FIND,
  WORKSPACE_REMOVE,
  WORKSPACE_RESTORE_EFFECT,
  WORKSPACE_SETTLED,
  WORKSPACE_START_EFFECT,
  WorkspaceFailed,
  WorkspaceKept,
  WorkspaceReady,
  WorkspaceRemoved,
  WorkspaceRemoving,
  WorkspaceRestoring,
  type WorkspaceStatus,
} from "./workspaces.ts";

const CreatedPayload = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("ready"),
    path: Schema.String,
    checkouts: Schema.Array(Checkout),
  }),
  Schema.Struct({ outcome: Schema.Literal("failed"), reason: Schema.String }),
]);
const CleanedPayload = Schema.Struct({
  threadId: Schema.String,
  outcome: Schema.Literals(["removed", "kept"]),
  reason: Schema.optionalKey(Schema.String),
  /** The cleanup was the user's `workspace rm --force`, so the hint does not suggest it again. */
  force: Schema.optionalKey(Schema.Boolean),
});
const WorkspaceBegin = commandOperation(WORKSPACE_BEGIN, {
  payload: Schema.Struct({ plan: WorkspacePlan }),
  result: NoResult,
});
/** The create effect's report. */
const WorkspaceCreated = commandOperation(WORKSPACE_CREATED, {
  payload: CreatedPayload,
  result: NoResult,
});
/** The cleanup effect's report. */
const WorkspaceCleaned = commandOperation(WORKSPACE_CLEANED, {
  payload: CleanedPayload,
  result: NoResult,
});
const CleanupEffectPayload = Schema.Struct({
  threadId: Schema.String,
  force: Schema.Boolean,
  explicit: Schema.Boolean,
});

const WHY_MAKING_OUTLIVES_ARCHIVE =
  "A workspace being made finishes, so its cleanup sees all of it (#53).";
const WHY_MAKING_OUTLIVES_ATTACH =
  "An attach waits for it; this spares one an attach did not see begin.";

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

const statusOf = (
  row: Pick<
    ThreadRow,
    | "thread_id"
    | "cwd"
    | "workspace_provider"
    | "workspace_branch"
    | "workspace_state"
    | "workspace_reason"
  >,
): WorkspaceStatus => ({
  threadId: row.thread_id,
  state: row.workspace_state ?? "ready",
  path: row.cwd,
  provider: row.workspace_provider ?? "shared",
  branch: row.workspace_branch,
  reason: row.workspace_reason,
});

export interface WorkspacesModuleOptions {
  readonly configDir: string;
  /** How long a create or remove may run. Tests shorten it. */
  readonly timeoutMs?: number;
  /** Extra environment for workspace commands. Tests put a fake `wt` on PATH with it. */
  readonly commandEnv?: Readonly<Record<string, string>>;
}

export const makeWorkspacesModule: (options: WorkspacesModuleOptions) => ModuleFactory = Effect.fn(
  "WorkspacesModule.makeWorkspacesModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const locks = yield* KeyedLock.make<string>();
  const searchPaths = yield* makePathSearch;
  const timeoutMs = options.timeoutMs ?? WORKSPACE_TIMEOUT_MS;
  const commandEnv = options.commandEnv === undefined ? {} : { env: options.commandEnv };

  /** The row's project as the config has it now, or undefined once it left the config. */
  const projectOf = (row: Pick<ThreadRow, "project">) =>
    Config.load(options.configDir).projects.find((candidate) => candidate.name === row.project);

  /**
   * The workspace settings to remove with, or why there are none. git-worktree needs no config,
   * so a project removed from the config still cleans up its git worktrees.
   */
  const plainGit = { provider: "git-worktree", base: undefined } as const;
  const settingsFor = (
    row: Pick<ThreadRow, "project" | "workspace_provider">,
    project: Config.Project | undefined,
  ): WorkspaceSettings | { readonly problem: string } => {
    if (project === undefined) {
      return row.workspace_provider === "git-worktree"
        ? plainGit
        : { problem: `Project ${row.project} is no longer in the config.` };
    }
    const resolved = resolveWorkspaceSettings(project);
    if ("problem" in resolved) return resolved;
    // The provider that made it removes it, whatever the project uses now.
    if (resolved.settings.provider === row.workspace_provider) return resolved.settings;
    return row.workspace_provider === "git-worktree"
      ? plainGit
      : {
          problem: `${row.project}'s workspace_provider is now ${resolved.settings.provider}, so its ${row.workspace_provider} commands are gone.`,
        };
  };

  const listFiles = (files: ReadonlyArray<string>) =>
    `${files.slice(0, 10).join(", ")}${files.length > 10 ? ", …" : ""}`;

  /**
   * Inspect, then remove or keep: the cleanup effect's work. On archive (`explicit` false) it
   * removes only a clean workspace whose branch is merged or pushed. The user's `workspace rm` removes
   * a clean one whatever its branch, and a dirty one only with `force`: regent checks, rather
   * than trusting a remove command to refuse (t3code `storageCleanup`: never force a dirty
   * checkout).
   */
  const cleanup = Effect.fn("WorkspacesModule.cleanup")(function* (
    row: ThreadRow,
    project: Config.Project | undefined,
    input: { readonly force: boolean; readonly explicit: boolean },
  ) {
    const kept = (reason: string) => ({ outcome: "kept" as const, reason });
    const branch = row.workspace_branch;
    if (branch === null) return { outcome: "removed" as const };
    const working = yield* stillWorkingIn(sql, row);
    if (working !== undefined) return kept(`Kept ${row.cwd} because ${working} in it.`);
    const recorded =
      row.workspace_checkouts === null ? undefined : decodeCheckouts(row.workspace_checkouts);
    const repos = recorded?.map((checkout) => checkout.repo) ?? project?.repos ?? [];
    // A workspace whose creation never finished recorded no checkouts: find them by branch.
    const checkouts = recorded ?? (yield* discoverCheckouts(repos, branch, timeoutMs));
    const onDisk = anyOnDisk(checkouts);
    const resolved = settingsFor(row, project);
    // With no checkout left, no provider command runs (#510), so it needs none of their config.
    if ("problem" in resolved && onDisk) return kept(resolved.problem);
    const settings = "problem" in resolved ? plainGit : resolved;
    const creator =
      row.creator === null || row.creator === "human"
        ? undefined
        : yield* readThread(sql, row.creator);
    const creatorCheckouts =
      creator?.workspace_checkouts == null ? [] : decodeCheckouts(creator.workspace_checkouts);
    const base =
      settings.provider === "shared" || settings.base === undefined ? [] : [settings.base];
    const inspected = yield* inspectWorkspace({
      checkouts,
      branch,
      timeoutMs,
      // "Merged into the base" (#44, #509): integrated into the configured base, the repo's own
      // checkout's HEAD, or its creator's checkout's HEAD. The start commit alone would count
      // every branch without commits as merged and every branch with them as not.
      mergeTargets: (repo) => [
        ...base,
        repo,
        ...creatorCheckouts.filter((checkout) => checkout.repo === repo).map((c) => c.path),
      ],
    });
    const dirty = inspected.clean
      ? []
      : [`it has uncommitted or untracked files (${listFiles(inspected.dirtyFiles)})`];
    if (input.explicit && !input.force && dirty.length > 0) {
      return kept(`Kept ${row.cwd} because ${dirty[0]}.`);
    }
    // With no checkout left, removing loses nothing: its branch stays unless merged.
    if (!input.explicit && onDisk) {
      const reasons = [
        ...dirty,
        ...(inspected.branchPushed ? [] : [`its branch ${branch} is neither merged nor pushed`]),
      ];
      if (reasons.length > 0) return kept(`Kept ${row.cwd} because ${reasons.join(" and ")}.`);
    }
    yield* removeWorkspace({
      settings,
      projectRoot: project?.root ?? row.cwd,
      path: row.cwd,
      branch,
      checkouts,
      force: input.force,
      // Whoever made it, a branch goes only where it is merged, and never with `--force`, which
      // drops the checkout and keeps the branch (#752).
      deleteBranches: input.force ? [] : inspected.merged,
      timeoutMs,
      ...commandEnv,
    });
    return { outcome: "removed" as const };
  });

  return {
    name: "workspaces",
    commands: {
      [WORKSPACE_BEGIN]: command(WorkspaceBegin, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("A workspace belongs to a Thread.");
          const row = yield* readThread(sql, threadId);
          if (row === undefined || row.workspace_state !== "creating") return {};
          return { effects: [createEffect(threadId, payload.plan)] };
        }),
      ),
      [WORKSPACE_CREATED]: command(
        WorkspaceCreated,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return yield* reject("A workspace belongs to a Thread.");
            const row = yield* readThread(sql, threadId);
            // Reported once already, or never asked for: nothing to do.
            if (row === undefined || row.workspace_state !== "creating") return {};
            if (payload.outcome === "failed") {
              const reason = `Could not create the workspace for ${qualifiedName(row)}: ${payload.reason}`;
              // Archived while it was being made: that archive already ended the rest.
              const order = isLive(row)
                ? yield* archiveOrder(sql, row, (id) => readThread(sql, id))
                : [];
              const failed = yield* failUnstartedRequests(sql, commandId, now, threadId, reason);
              // Staged before the cascade, so it finds the Request already failed for its reason.
              yield* stage([newEvent(WorkspaceFailed, { threadId, reason }), ...failed.events]);
              if (order.length === 0) return { effects: failed.effects };
              // Unlike `regent archive` (#513), it cannot wait for a TUI to close (#651).
              yield* endDescendantAttaches(sql, order, row);
              const archived = yield* archiveSubtree(sql, {
                commandId,
                now,
                order,
                root: row,
                rootReason: `${qualifiedName(row)} was archived before it replied: its workspace could not be made.`,
              });
              return {
                effects: [...failed.effects, ...archived.effects],
                cancelPendingEffects: archived.cancel,
              };
            }
            const ready = newEvent(WorkspaceReady, {
              threadId,
              path: payload.path,
              checkouts: payload.checkouts,
            });
            // Archived while it was being made: clean up what was made.
            if (isArchived(row)) {
              yield* stage([ready, newEvent(WorkspaceRemoving, { threadId })]);
              return {
                effects: [cleanupEffect(commandId, { threadId, force: false, explicit: false })],
              };
            }
            // An attach waiting for this workspace sends the Requests itself as it hands off, so
            // the Thread is born in its TUI (#830).
            const attach = yield* Phase.make(sql).snapshot(threadId);
            if (attach !== undefined && Phase.awaitsWorkspace(attach)) {
              yield* stage([ready]);
              return {};
            }
            // A Request whose create attaches next waits for that attach, which may not be
            // recorded yet: sending it now would start the Thread headless (#833).
            const requests = (yield* openIncoming(sql, threadId)).filter(
              (request) => request.awaits_attach !== 1,
            );
            yield* stage([ready]);
            return { effects: requests.flatMap((request) => sendRequest(request).effects) };
          }),
        {
          // A failure archives the Thread's subtree, as `thread.archive` does.
          lockThreads: ({ threadId, payload }) =>
            threadId === undefined || payload.outcome !== "failed"
              ? Effect.succeed([])
              : subtreeLocks(sql, threadId),
        },
      ),
      [WORKSPACE_REMOVE]: command(WorkspaceRemove, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined)
            return yield* reject("Name the Thread whose workspace to remove.");
          const row = yield* readThread(sql, threadId);
          if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (row.workspace_provider === null || row.workspace_provider === "shared") {
            return yield* reject(
              `${qualifiedName(row)} works in a shared workspace (${row.cwd}), which Regent never removes.`,
            );
          }
          if (isLive(row)) {
            return yield* reject(
              `${qualifiedName(row)} is live and works in ${row.cwd}. Archive it first (\`regent archive ${row.thread_id}\`); archiving removes a clean, merged workspace by itself.`,
            );
          }
          if (!removable(row)) {
            return yield* reject(`${qualifiedName(row)}'s workspace ${row.cwd} is already gone.`);
          }
          if (row.workspace_state === "removing" || row.workspace_state === "creating") {
            return yield* reject(
              `${qualifiedName(row)}'s workspace is being ${row.workspace_state === "creating" ? "created" : "removed"}. Try again when that ends.`,
            );
          }
          const working = yield* stillWorkingIn(sql, row);
          if (working !== undefined) {
            return yield* reject(
              `${working} in ${row.cwd}. Archive first what works there, then remove the workspace.`,
            );
          }
          const force = payload.force === true;
          yield* stage([newEvent(WorkspaceRemoving, { threadId })]);
          return {
            effects: [cleanupEffect(commandId, { threadId, force, explicit: true })],
            result: {
              ...statusOf(row),
              state: "removing",
              thread: qualifiedName(row),
            },
          };
        }),
      ),
      [WORKSPACE_CLEANED]: command(WorkspaceCleaned, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const row = yield* readThread(sql, payload.threadId);
          if (row === undefined || row.workspace_state !== "removing") return {};
          const threadId = row.thread_id;
          if (payload.outcome === "removed") {
            yield* stage([
              newEvent(WorkspaceRemoved, { threadId }),
              ...(yield* resolveAttention(
                sql,
                { causeKeys: [keptCause(threadId)] },
                "The workspace was removed.",
              )),
            ]);
            return {};
          }
          const reason = payload.reason ?? "It could not be removed.";
          const attention = yield* openAttention(sql, commandId, now, {
            kind: "workspace-kept",
            threadId,
            causeKey: keptCause(threadId),
            summary: reason,
            hint:
              payload.force === true
                ? `Remove ${row.cwd} yourself, then run \`regent workspace rm ${threadId}\`.`
                : `Merge or push its branch${row.workspace_branch === null ? "" : ` ${row.workspace_branch}`} and run \`regent workspace rm ${threadId}\`, or discard it with \`regent workspace rm ${threadId} --force\`.`,
          });
          yield* stage([newEvent(WorkspaceKept, { threadId, reason }), ...attention.events]);
          return {};
        }),
      ),
    },
    projectors: [
      projector(WorkspaceReady, (event) => {
        const p = event.payload;
        return sql`
          UPDATE threads SET workspace_state = 'ready', cwd = ${p.path},
            workspace_checkouts = ${JSON.stringify(p.checkouts)}, workspace_reason = NULL
          WHERE thread_id = ${p.threadId}
        `.pipe(Effect.asVoid);
      }),
      projector(WorkspaceFailed, (event) => {
        const p = event.payload;
        return sql`
          UPDATE threads SET workspace_state = 'failed', workspace_reason = ${p.reason}
          WHERE thread_id = ${p.threadId}
        `.pipe(Effect.asVoid);
      }),
      projector(WorkspaceRemoving, (event) => {
        const p = event.payload;
        return sql`
          UPDATE threads SET workspace_state = 'removing' WHERE thread_id = ${p.threadId}
        `.pipe(Effect.asVoid);
      }),
      projector(WorkspaceRemoved, (event) => {
        const p = event.payload;
        return sql`
          UPDATE threads SET workspace_state = 'removed', workspace_reason = NULL
          WHERE thread_id = ${p.threadId}
        `.pipe(Effect.asVoid);
      }),
      projector(WorkspaceRestoring, (event) => {
        const p = event.payload;
        return sql`
          UPDATE threads SET workspace_state = 'creating', workspace_reason = NULL
          WHERE thread_id = ${p.threadId}
        `.pipe(Effect.asVoid);
      }),
      projector(WorkspaceKept, (event) => {
        const p = event.payload;
        return sql`
          UPDATE threads SET workspace_state = 'kept', workspace_reason = ${p.reason}
          WHERE thread_id = ${p.threadId}
        `.pipe(Effect.asVoid);
      }),
    ],
    effects: {
      [WORKSPACE_START_EFFECT]: effect(
        Schema.Struct({ threadId: Schema.String, plan: WorkspacePlan }),
        {
          processBound: false,
          outlives: { archive: WHY_MAKING_OUTLIVES_ARCHIVE },
          execute: ({ payload }) =>
            Effect.succeed({
              type: WORKSPACE_BEGIN,
              threadId: payload.threadId,
              payload: { plan: payload.plan },
            }),
        },
      ),
      [WORKSPACE_CREATE_EFFECT]: effect(Schema.Struct({ plan: WorkspacePlan }), {
        processBound: false,
        outlives: {
          attach: `A first create (#581) makes the directory the TUI runs in. ${WHY_MAKING_OUTLIVES_ATTACH}`,
          archive: WHY_MAKING_OUTLIVES_ARCHIVE,
        },
        execute: ({ threadId, payload }) =>
          threadId === undefined
            ? Effect.void
            : locks
                .withLock(
                  payload.plan.projectRoot,
                  createWorkspace(payload.plan, { timeoutMs, ...commandEnv }),
                )
                .pipe(
                  Effect.map((created) => ({
                    outcome: "ready" as const,
                    path: created.path,
                    checkouts: created.checkouts,
                  })),
                  Effect.catch((error) =>
                    Effect.succeed({ outcome: "failed" as const, reason: error.detail }),
                  ),
                  Effect.map((reported) => ({
                    type: WORKSPACE_CREATED,
                    threadId,
                    payload: reported,
                  })),
                ),
      }),
      [WORKSPACE_RESTORE_EFFECT]: effect(
        Schema.Struct({
          threadId: Schema.String,
          /** Absent from a restore queued before #584. */
          missing: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        {
          processBound: false,
          outlives: {
            attach: `An unarchive's restore (#566) makes the directory the TUI runs in. ${WHY_MAKING_OUTLIVES_ATTACH}`,
            archive: WHY_MAKING_OUTLIVES_ARCHIVE,
          },
          execute: Effect.fn("WorkspacesModule.restoreEffect")(function* ({ payload }) {
            const row = yield* readThread(sql, payload.threadId).pipe(Effect.orDie);
            if (row === undefined || row.workspace_state !== "creating") return;
            const project = projectOf(row);
            // The provider that made it sets it up again. With its config gone, git alone makes it.
            const settings = settingsFor(row, project);
            const restore =
              row.workspace_branch === null || row.workspace_checkouts === null
                ? Effect.fail({ detail: "it has no recorded branch and checkouts to make again." })
                : restoreWorkspace({
                    path: row.cwd,
                    branch: row.workspace_branch,
                    checkouts: decodeCheckouts(row.workspace_checkouts),
                    missing: payload.missing ?? [],
                    ...("problem" in settings ? {} : { settings }),
                    projectRoot: project?.root ?? row.cwd,
                    thread: row.name,
                    timeoutMs,
                    ...commandEnv,
                  });
            // The create effect's lock key.
            const reported = yield* locks.withLock(project?.root ?? row.cwd, restore).pipe(
              Effect.map((made) => ({
                outcome: "ready" as const,
                path: made.path,
                checkouts: made.checkouts,
              })),
              Effect.catch((error) =>
                Effect.succeed({ outcome: "failed" as const, reason: error.detail }),
              ),
            );
            return { type: WORKSPACE_CREATED, threadId: payload.threadId, payload: reported };
          }),
        },
      ),
      [WORKSPACE_CLEANUP_EFFECT]: effect(CleanupEffectPayload, {
        processBound: false,
        execute: Effect.fn("WorkspacesModule.cleanupEffect")(function* ({ payload }) {
          const row = yield* readThread(sql, payload.threadId).pipe(Effect.orDie);
          if (row === undefined) return;
          const project = projectOf(row);
          // The create effect's lock key. A project gone from the config makes no workspaces.
          const outcome = yield* locks
            .withLock(project?.root ?? row.cwd, cleanup(row, project, payload))
            .pipe(
              Effect.catch((error) =>
                Effect.succeed({
                  outcome: "kept" as const,
                  reason: `Could not remove ${row.cwd}: ${error.message}`,
                }),
              ),
            );
          return {
            type: WORKSPACE_CLEANED,
            threadId: payload.threadId,
            payload: {
              threadId: payload.threadId,
              ...outcome,
              ...(payload.force ? { force: true } : {}),
            },
          };
        }),
      }),
    },
    queries: {
      [WORKSPACE_FIND]: query(WorkspaceFind, ({ ref, project }) =>
        Effect.gen(function* () {
          const address = parseAddress(ref);
          if ("problem" in address) return yield* reject(address.problem);
          const name = address.name;
          const inProject = address.project ?? project;
          const row = isThreadId(ref)
            ? yield* readThread(sql, ref.toLowerCase())
            : (yield* sql<ThreadRow>`
                  SELECT * FROM threads
                  WHERE name = ${name} AND (${inProject ?? null} IS NULL OR project = ${inProject ?? null})
                    AND workspace_provider IS NOT NULL AND workspace_provider <> 'shared'
                  ORDER BY archived_at IS NULL DESC, created_at DESC, rowid DESC
                `)[0];
          if (row === undefined) {
            return yield* reject(`No Thread "${ref}" has an isolated workspace.`);
          }
          return { ...statusOf(row), thread: qualifiedName(row) };
        }),
      ),
      [WorkspacePaths.name]: query(WorkspacePaths, ({ threadId, query }) =>
        Effect.gen(function* () {
          const row = yield* readThread(sql, threadId);
          if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          return yield* searchPaths(row.cwd, query).pipe(
            Effect.catchTags({
              WorkspaceCommandFailed: (error) =>
                reject(`Could not search ${row.cwd}: ${error.message}`),
            }),
          );
        }),
      ),
    },
    streams: {
      [WORKSPACE_SETTLED]: stream(WorkspaceSettled, ({ threadId }) =>
        Effect.gen(function* () {
          // Subscribe before reading, so a change between the two is not missed.
          const committed = yield* engine.subscribe;
          const current = yield* readThread(sql, threadId);
          if (current === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (isSettled(current.workspace_state ?? "ready")) {
            return Stream.make(statusOf(current));
          }
          return committed.pipe(
            Stream.filter((event) => WORKSPACE_EVENTS.some((defined) => isEvent(defined, event))),
            Stream.mapEffect(() => readThread(sql, threadId).pipe(Effect.orDie)),
            Stream.filter(
              (row): row is ThreadRow =>
                row !== undefined && isSettled(row.workspace_state ?? "ready"),
            ),
            Stream.map(statusOf),
            Stream.take(1),
          );
        }),
      ),
    },
  };
});
