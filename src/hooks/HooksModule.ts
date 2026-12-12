/**
 * Lifecycle hooks (ADR-0015): commands from the user's config that run when something happens to a
 * Thread, with a JSON account of it on stdin. Which hooks run, from `config.toml`, the Thread's
 * project file, and its role, is `hookConfig.ts`'s.
 *
 * - When. A reaction to the event (`Module.reactions`) enqueues one effect per hook in the
 *   transaction that commits the event, reading the config then. The effect runs it after commit,
 *   so a hook runs at least once: a daemon that dies mid-run replays it. A Thread's `post-` hooks
 *   share one effect queue of their own (`hooks:<thread id>`), so they run in event order, never
 *   hold back the Thread's deliveries, and run alongside other Threads' hooks.
 * - `pre-start` is the one that holds deliveries back. It runs once a new Thread has its
 *   workspace, on the Thread's own effect queue, which then holds every delivery yet to come, the
 *   first included, until it exits. It cannot veto: a failure raises the same attention item as a
 *   `post-` hook's, and the deliveries go on. An attach it makes spares it (its effect outlives
 *   an attach) and puts the deliveries waiting behind it back for the TUI, so the Thread is born
 *   in that TUI.
 * - Who. Each run gets a credential (`HookRuns.ts`), so its `regent` calls act as `hook:<name>`
 *   at the event's causation depth plus one. Past {@link MAX_HOOK_DEPTH}, no hook runs and one
 *   attention item names the chain. The Threads a run creates are capped at the permission mode
 *   of the Thread whose event ran it, or at the causing hook's cap, or not at all when the user
 *   caused the event (#187), so a restricted agent cannot reach a broader mode through a hook.
 * - Failure. A non-zero exit or a timeout raises one attention item per hook and Thread, resolved
 *   when that hook next succeeds for that Thread. `regent show` lists a Thread's recent runs.
 * - Inspection. `regent hooks` lists every hook with its file; `regent hooks test` builds the
 *   input a hook would read now and runs nothing (Worktrunk's `wt hook show` and `--dry-run`).
 *
 * Prior art: t3code has no user lifecycle hooks. Worktrunk's `post-` hooks run in the background
 * after their event, and its `pre-` hooks block it, from user config; regent reads the same
 * `argv | script | named table` shapes. Deviations from Worktrunk: a named table's commands run
 * one after another, not concurrently, so one Thread's hooks keep their order; a failed hook
 * raises an attention item rather than writing a log line; a failed `pre-start` does not stop
 * the Thread, as a failed Worktrunk `pre-` hook stops its command (ADR-0015); and the input is
 * JSON on stdin (as Claude Code's hooks), not template variables.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Resolves the hook's cwd and home synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  AttentionOpened,
  type AttentionRow,
  joinedItemView,
  type JoinedThreadName,
  openAttention,
  resolveAttention,
  toItemView,
} from "../attention/attention.ts";
import { AttachRunning } from "../attach/AttachModule.ts";
import { AttachEnded } from "../attach/events.ts";
import { HookAttach } from "../attach/operations.ts";
import * as Phase from "../attach/phase.ts";
import * as Config from "../config/Config.ts";
import {
  type Command,
  command,
  DaemonEngine,
  DaemonSocketPath,
  effect,
  HookPrincipal,
  type ModuleFactory,
  type NewEffect,
  reaction,
  type StoredEvent,
  stage,
} from "../engine/Module.ts";
import { CommandRejected, query } from "../engine/Module.ts";
import { newEvent } from "../engine/Event.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { hookEnv } from "../env.ts";
import {
  lastStateChange,
  PullRequestChange,
  PullRequestStateChanged,
} from "../pullRequests/stateChange.ts";
import { RequestEnded, RequestOpened } from "../requests/requests.ts";
import { ThreadArchived } from "../threads/archive.ts";
import { ThreadCreated, ThreadSettled } from "../threads/ThreadsModule.ts";
import { ThreadUnsettled } from "../threads/unsettled.ts";
import * as Row from "../threads/row.ts";
import { PermissionMode, qualifiedName } from "../threads/vocabulary.ts";
import { WorkspaceReady } from "../workspaces/workspaces.ts";
import { allHooks, threadHooks } from "./hookConfig.ts";
import { HookFinished } from "./hookHistory.ts";
import { HOOK_CREDENTIAL_VARIABLE, HOOK_RUN_EFFECT, HookRuns } from "./HookRuns.ts";
import type { HookRunner } from "./HookRunner.ts";
import { HOOK_LIST, HOOK_TEST, HookList, type HookPreview, HookTest } from "./operations.ts";
import {
  ROLE_LIST,
  type RoleListResult,
  THREAD_RESOLVE,
  THREAD_SHOW,
  type ThreadView,
} from "../threads/operations.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The mode hooks: whose TUI opening or closing runs each. */
const MODE_EVENTS = {
  "post-attach": { change: "attach", ofParent: false },
  "post-detach": { change: "detach", ofParent: false },
  "post-parent-attach": { change: "attach", ofParent: true },
  "post-parent-detach": { change: "detach", ofParent: true },
} as const;
type ModeEvent = keyof typeof MODE_EVENTS;

/** Events at a greater causation depth run no hooks. */
const MAX_HOOK_DEPTH = 8;
const POST_TIMEOUT_MS = 60_000;
const PRE_START_TIMEOUT_MS = 30_000;

const HOOK_CHAIN_EFFECT = "hook.chain";
const HOOK_CHAIN_STOPPED = "hook.chain-stopped";

/** What one hook run needs, fixed when its event commits. */
const HookRunPayload = Schema.Struct({
  event: Config.HookEvent,
  name: Schema.String,
  argv: Schema.Array(Schema.String),
  source: Schema.String,
  /** Its dotted key in `source`; absent in a run enqueued before hook layers. */
  key: Schema.optionalKey(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  /** The event's causation depth: 0 when the user, an agent, or regent caused it. */
  depth: Schema.Number,
  chain: Schema.Array(Schema.String),
  /** The permission mode capping the Threads it creates; absent when the user caused the event. */
  cap: Schema.optionalKey(PermissionMode),
  /** `project:name`, or `regent` for an event about no Thread. */
  label: Schema.String,
  requestId: Schema.optionalKey(Schema.String),
  attention: Schema.optionalKey(Schema.Unknown),
  /** The attach whose TUI opened or closed: the Thread's own, or its parent's. */
  attach: Schema.optionalKey(HookAttach),
  pullRequest: Schema.optionalKey(PullRequestChange),
});
type HookRunPayload = typeof HookRunPayload.Type;

const HookChainPayload = Schema.Struct({
  event: Config.HookEvent,
  threadId: Schema.NullOr(Schema.String),
  label: Schema.String,
  /** The hook whose command caused the event. */
  principal: HookPrincipal,
});

/** A hook run's report, which the event of the same name records unchanged. */
const HookFinishedCommand = commandOperation(HookFinished.name, {
  payload: HookFinished.payload,
  result: NoResult,
});

const HookChainStopped = commandOperation(HOOK_CHAIN_STOPPED, {
  payload: HookChainPayload,
  result: NoResult,
});

/** One per hook and Thread: two layers may each define an unnamed hook for one event. */
const failedCause = (
  hook: {
    readonly event: string;
    readonly name: string;
    readonly source: string;
    readonly key?: string;
  },
  threadId: string | null,
) =>
  `hook-failed:${hook.event}:${hook.name}:${hook.source}#${hook.key ?? ""}:${threadId ?? "regent"}`;

/** A Thread's `post-` hook queue, apart from its own effects. */
const queueOf = (threadId: string | null) => (threadId === null ? "hooks" : `hooks:${threadId}`);

export interface HooksModuleOptions {
  readonly configDir: string;
  readonly runner: HookRunner;
}

export const makeHooksModule: (options: HooksModuleOptions) => ModuleFactory = Effect.fn(
  "HooksModule.makeHooksModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const socketPath = yield* DaemonSocketPath;
  const hookRuns = yield* HookRuns;
  const phases = Phase.make(sql);

  /** A query of another module's; its only failure a client sees is a rejection. */
  const ask = (name: string, input: unknown) =>
    engine
      .query(name, input)
      .pipe(Effect.catchTags({ UnknownQuery: Effect.die, InvalidPayload: Effect.die }));

  /** The project and role a Thread's hooks come from, or null for an event about no Thread. */
  const hookScopeOf = Effect.fn("HooksModule.hookScopeOf")(function* (threadId: string | null) {
    if (threadId === null) return null;
    const thread = yield* Row.readThread(sql, threadId);
    return thread === undefined ? null : { project: thread.project, role: thread.role };
  });

  /** A Thread's permission mode; none for an event about no Thread, which no agent caused. */
  const modeOf = Effect.fn("HooksModule.modeOf")(function* (threadId: string | null) {
    if (threadId === null) return undefined;
    return (yield* Row.readThread(sql, threadId))?.permission_mode;
  });

  const labelOf = Effect.fn("HooksModule.labelOf")(function* (threadId: string | null) {
    if (threadId === null) return "Regent";
    const thread = yield* Row.readThread(sql, threadId);
    return thread === undefined ? threadId : qualifiedName(thread);
  });

  /** The effects that run `event`'s hooks for a Thread, or stop the chain past the depth cap. */
  const hooksFor = Effect.fn("HooksModule.hooksFor")(function* (
    event: Config.HookEvent,
    threadId: string | null,
    stored: StoredEvent,
    cause: Command,
    how: {
      readonly data?: Pick<HookRunPayload, "requestId" | "attention" | "attach" | "pullRequest">;
      readonly maxDepth?: number;
      /** The hook the event's causation runs back to, when not the command's own sender. */
      readonly hook?: HookPrincipal | undefined;
      /** The user caused the event, as the record shows: their create, attach, detach, or stop. */
      readonly byHuman?: boolean;
      /** The Thread whose event it is, when not the one the hooks run for: a child's parent. */
      readonly eventThread?: string;
    } = {},
  ) {
    const set = threadHooks(Config.load(options.configDir), yield* hookScopeOf(threadId));
    for (const problem of set.problems) {
      yield* Effect.logWarning("A hook entry is disabled", {
        event,
        problem: Config.formatProblem(problem),
      });
    }
    const hooks = set.hooks.filter((hook) => hook.event === event);
    if (hooks.length === 0) return [];
    const label = yield* labelOf(threadId);
    // One event can run several events' hooks (pre-start and post-create), and hooks for
    // several Threads (a parent's children).
    const id = `${cause.commandId}:${stored.sequence}:${event}:${threadId ?? "regent"}`;
    const principal = how.hook ?? cause.hook;
    const depth = Math.min(principal?.depth ?? 0, how.maxDepth ?? Infinity);
    const cap =
      principal !== undefined
        ? principal.cap
        : how.byHuman === true
          ? undefined
          : yield* modeOf(how.eventThread ?? threadId);
    if (principal !== undefined && depth > MAX_HOOK_DEPTH) {
      return [
        {
          id: `hook-chain:${id}`,
          type: HOOK_CHAIN_EFFECT,
          threadId: queueOf(threadId),
          payload: { event, threadId, label, principal },
        },
      ] satisfies ReadonlyArray<NewEffect>;
    }
    return hooks.map((hook, index): NewEffect => ({
      id: `hook:${id}:${index}`,
      type: HOOK_RUN_EFFECT,
      threadId: event === "pre-start" && threadId !== null ? threadId : queueOf(threadId),
      payload: {
        event,
        name: hook.name,
        argv: hook.argv,
        source: hook.source,
        key: hook.key,
        threadId,
        depth,
        chain: principal?.chain ?? [],
        ...(cap === undefined ? {} : { cap }),
        label,
        ...how.data,
      } satisfies HookRunPayload,
    }));
  });

  const show = (threadId: string) => ask(THREAD_SHOW, { ref: threadId });

  /** The Thread's workspace, or, once it is gone, its project's root, or else the home directory. */
  const cwdOf = (thread: unknown) => {
    const view = thread as { readonly cwd?: string; readonly project?: string } | null;
    if (view?.cwd !== undefined && NodeFS.existsSync(view.cwd)) return view.cwd;
    const project = Config.load(options.configDir).projects.find(
      (candidate) => candidate.name === view?.project,
    );
    return project?.root ?? NodeOS.homedir();
  };

  /** The JSON a hook reads on stdin, built when it runs: the Thread as `regent show` gives it now. */
  const payloadOf = Effect.fn("HooksModule.payloadOf")(function* (
    run: Pick<
      HookRunPayload,
      "event" | "name" | "threadId" | "depth" | "requestId" | "attention" | "attach" | "pullRequest"
    >,
  ) {
    const thread = run.threadId === null ? null : yield* show(run.threadId);
    const parentId = (thread as { readonly parent?: string | null } | null)?.parent ?? null;
    const parent = parentId === null ? null : yield* show(parentId);
    const request =
      run.requestId === undefined
        ? {}
        : { request: yield* ask("request.get", { requestId: run.requestId }) };
    const attention = run.attention === undefined ? {} : { attention: run.attention };
    const attach = run.attach === undefined ? {} : { attach: run.attach };
    const pullRequest = run.pullRequest === undefined ? {} : { pullRequest: run.pullRequest };
    return {
      payload: {
        version: 1,
        event: run.event,
        hook: run.name,
        thread,
        parent,
        ...request,
        ...attention,
        ...attach,
        ...pullRequest,
        depth: run.depth,
      },
      cwd: cwdOf(thread),
    };
  });

  /** The data `event` would carry for the Thread now: its latest Request, item, or the like. */
  const testData = Effect.fn("HooksModule.testData")(function* (
    event: Config.HookEvent,
    threadId: string,
    label: string,
  ) {
    if (event === "post-request-start") {
      const rows = yield* sql<{ readonly request_id: string }>`
        SELECT request_id FROM requests WHERE responder = ${threadId}
        ORDER BY rowid DESC LIMIT 1
      `;
      const requestId = rows[0]?.request_id;
      if (requestId === undefined) {
        return yield* new CommandRejected({
          reason: `${label} has been sent no Request, so post-request-start has nothing to show. Test it once it has one.`,
        });
      }
      return { requestId };
    }
    if (event === "post-request-end") {
      const rows = yield* sql<{ readonly request_id: string }>`
        SELECT request_id FROM requests WHERE responder = ${threadId} AND state != 'open'
        ORDER BY ended_at DESC, rowid DESC LIMIT 1
      `;
      const requestId = rows[0]?.request_id;
      if (requestId === undefined) {
        return yield* new CommandRejected({
          reason: `${label} has served no Request that has ended, so post-request-end has nothing to show. Test it once one has.`,
        });
      }
      return { requestId };
    }
    if (event === "post-pr-change") {
      const pullRequest = yield* lastStateChange(sql, threadId);
      if (pullRequest === undefined) {
        return yield* new CommandRejected({
          reason: `${label} has had no pull request change, so post-pr-change has nothing to show. Test it once its workspace's branch has a pull request.`,
        });
      }
      return { pullRequest };
    }
    if (event === "post-attention") {
      const rows = yield* sql<AttentionRow>`
        SELECT * FROM attention_items WHERE thread_id = ${threadId}
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) {
        return yield* new CommandRejected({
          reason: `${label} has had no attention item, so post-attention has nothing to show. Test it once it has one.`,
        });
      }
      // The Request it is about, as the event that opened it names it.
      const opened = yield* sql<{ readonly request_id: string | null }>`
        SELECT json_extract(payload_json, '$.requestId') AS request_id FROM events
        WHERE event_type = ${AttentionOpened.name}
          AND json_extract(payload_json, '$.itemId') = ${row.item_id}
      `;
      const requestId = opened[0]?.request_id ?? null;
      return {
        // As the item was when it opened, which is when post-attention runs.
        attention: toItemView({ ...row, resolved_at: null, resolution: null }, label),
        ...(requestId === null ? {} : { requestId }),
      };
    }
    const mode = MODE_EVENTS[event as ModeEvent];
    if (mode !== undefined) {
      // The attach as it is now: the Thread's own, or its parent's.
      const whose = mode.ofParent
        ? ((yield* Row.readThread(sql, threadId))?.parent ?? null)
        : threadId;
      if (whose === null) {
        return yield* new CommandRejected({
          reason: `${label} has no parent, so ${event} never runs for it.`,
        });
      }
      const s = yield* phases.snapshot(whose);
      if (s === undefined) {
        const who = mode.ofParent ? `${label}'s parent` : label;
        return yield* new CommandRejected({
          reason: `${who} is not attached, so ${event} has no attach to show. Test it while it is.`,
        });
      }
      const attach = Phase.hookView(s);
      return { attach: mode.change === "detach" ? { ...attach, detachedBy: null } : attach };
    }
    return {};
  });

  const runHook = Effect.fn("HooksModule.runHook")(function* (run: HookRunPayload) {
    const principal: HookPrincipal = {
      name: run.name,
      depth: run.depth + 1,
      chain: [...run.chain, `${run.event} ${run.label} → hook:${run.name}`],
      ...(run.cap === undefined ? {} : { cap: run.cap }),
    };
    const built = yield* Effect.result(payloadOf(run));
    // The archive spared it to let a running one finish; one that never started has no Thread
    // left to prepare.
    const archived =
      run.event === "pre-start" &&
      built._tag === "Success" &&
      run.threadId !== null &&
      Row.isArchived(yield* Row.readThread(sql, run.threadId));
    const outcome = archived
      ? { ok: true as const }
      : built._tag === "Failure"
        ? {
            ok: false as const,
            detail: `Regent could not build its input: ${String((built.failure as { message?: string }).message ?? built.failure)}`,
          }
        : yield* Effect.scoped(
            Effect.gen(function* () {
              const credential = yield* hookRuns.issue(principal);
              const env = hookEnv(process.env, {
                REGENT_STATE_DIR: NodePath.dirname(socketPath),
                [HOOK_CREDENTIAL_VARIABLE]: credential,
              });
              const input = yield* encodeJson(built.success.payload).pipe(Effect.orDie);
              return yield* options.runner({
                argv: run.argv,
                cwd: built.success.cwd,
                env,
                input: `${input}\n`,
                timeoutMs: run.event === "pre-start" ? PRE_START_TIMEOUT_MS : POST_TIMEOUT_MS,
              });
            }),
          );
    return {
      type: HookFinishedCommand.name,
      ...(run.threadId === null ? {} : { threadId: run.threadId }),
      payload: {
        event: run.event,
        name: run.name,
        source: run.source,
        ...(run.key === undefined ? {} : { key: run.key }),
        threadId: run.threadId,
        label: run.label,
        ok: outcome.ok,
        ...(outcome.ok ? {} : { detail: outcome.detail }),
      },
      hook: principal,
    };
  });

  /**
   * A Thread's TUI opened or closed: its own hooks, then each live child's parent hooks, at the
   * causation depth of whoever asked for the attach or the detach. The wrapper's report that
   * records the change speaks for no one, so the depth comes from the attach's record.
   */
  const modeChanged = Effect.fn("HooksModule.modeChanged")(function* (
    change: "attach" | "detach",
    threadId: string,
    stored: StoredEvent,
    cause: Command,
    attach: HookAttach,
    hook: HookPrincipal | undefined,
  ) {
    // A TUI that closed by itself is not counted as the user's detach: an agent can end it too.
    const byHuman = (change === "attach" ? attach.requestedBy : attach.detachedBy) === "human";
    const how = { data: { attach }, hook, byHuman };
    const own = yield* hooksFor(`post-${change}`, threadId, stored, cause, how);
    const children = yield* sql<Pick<Row.ThreadRow, "thread_id">>`
      SELECT thread_id FROM threads
      WHERE parent = ${threadId} AND archived_at IS NULL
      ORDER BY created_at, thread_id
    `;
    const followers = [];
    for (const child of children) {
      followers.push(
        ...(yield* hooksFor(`post-parent-${change}`, child.thread_id, stored, cause, {
          ...how,
          eventThread: threadId,
        })),
      );
    }
    return [...own, ...followers];
  });

  return {
    name: "hooks",
    reactions: [
      reaction(
        ThreadCreated,
        Effect.fn("HooksModule.threadCreated")(function* (event, cause) {
          const created = event.payload;
          const how = { byHuman: created.creator === "human" };
          // An isolated child's pre-start waits for its workspace (`workspace.ready`).
          const preStart =
            created.workspaceState === "creating"
              ? []
              : yield* hooksFor("pre-start", created.threadId, event, cause, how);
          return [
            ...preStart,
            ...(yield* hooksFor("post-create", created.threadId, event, cause, how)),
          ];
        }),
      ),
      reaction(
        WorkspaceReady,
        Effect.fn("HooksModule.workspaceReady")(function* (event, cause) {
          const threadId = event.payload.threadId;
          const thread = yield* Row.readThread(sql, threadId);
          if (!Row.isLive(thread)) return [];
          return yield* hooksFor("pre-start", threadId, event, cause, {
            byHuman: thread.creator === "human",
          });
        }),
      ),
      reaction(ThreadArchived, (event, cause) =>
        hooksFor("post-archive", event.threadId ?? null, event, cause),
      ),
      reaction(ThreadSettled, (event, cause) =>
        hooksFor("post-settle", event.threadId ?? null, event, cause),
      ),
      // Only the user's own attach unsettles a Thread by attaching it, so the user caused that one.
      // A prompt typed in its TUI may be a Claude wakeup that reads as typed (#526), so not that.
      // An unarchive's is not either: an agent may unarchive too, and, as for an archive (ADR-0015),
      // the event does not record who asked (#637).
      reaction(ThreadUnsettled, (event, cause) =>
        hooksFor("post-unsettle", event.threadId ?? null, event, cause, {
          byHuman: event.payload.cause === "attach",
        }),
      ),
      // As the Request opens, before its Message is delivered: the hook runs on the Thread's hook
      // queue, so its turn waits for nothing.
      reaction(
        RequestOpened,
        Effect.fn("HooksModule.requestOpened")(function* (event, cause) {
          const { requestId, kind, requester, responder } = event.payload;
          // A question asked of the user has no Thread serving it.
          if (responder === "human") return [];
          // A create's is caused by whoever created the Thread, as its post-create is. A question's
          // is caused by the Thread that asks, which the hook's creates may not outrank.
          const how =
            kind === "question"
              ? { eventThread: requester }
              : { byHuman: (yield* Row.readThread(sql, responder))?.creator === "human" };
          return yield* hooksFor("post-request-start", responder, event, cause, {
            data: { requestId },
            ...how,
          });
        }),
      ),
      reaction(
        RequestEnded,
        Effect.fn("HooksModule.requestEnded")(function* (event, cause) {
          const { requestId, endedBy } = event.payload;
          const rows = yield* sql<{ readonly responder: string }>`
          SELECT responder FROM requests WHERE request_id = ${requestId}
        `;
          const responder = rows[0]?.responder;
          if (responder === undefined) return [];
          return yield* hooksFor("post-request-end", responder, event, cause, {
            data: { requestId },
            byHuman: endedBy === "human",
          });
        }),
      ),
      // The sweep or a turn's end found it, so nobody caused it: the hook is capped at the mode of
      // the Thread that owns the workspace.
      reaction(PullRequestStateChanged, (event, cause) =>
        hooksFor("post-pr-change", event.payload.threadId, event, cause, {
          data: { pullRequest: event.payload.pullRequest },
        }),
      ),
      reaction(
        AttachRunning,
        Effect.fn("HooksModule.attachRunning")(function* (event, cause) {
          if (event.threadId === undefined) return [];
          const s = yield* phases.snapshot(event.threadId);
          if (s === undefined) return [];
          return yield* modeChanged(
            "attach",
            event.threadId,
            event,
            cause,
            Phase.hookView(s),
            Phase.askedByHook(s),
          );
        }),
      ),
      reaction(AttachEnded, (event, cause) => {
        const ended = event.payload.attach;
        // An attach whose TUI never ran changed no mode a hook follows.
        if (event.threadId === undefined || !ended.ran) return Effect.succeed([]);
        const { ran: _ran, hook, ...attach } = ended;
        return modeChanged("detach", event.threadId, event, cause, attach, hook);
      }),
      reaction(
        AttentionOpened,
        Effect.fn("HooksModule.attentionOpened")(function* (event, cause) {
          const { itemId, requestId } = event.payload;
          const rows = yield* sql<AttentionRow & JoinedThreadName>`
          SELECT a.*, t.project, t.name FROM attention_items a
          LEFT JOIN threads t ON t.thread_id = a.thread_id
          WHERE a.item_id = ${itemId}
        `;
          const row = rows[0];
          if (row === undefined) return [];
          // An item about hooks runs post-attention even past the depth cap, so the user hears of it, but
          // at the cap, so nothing that hook causes runs another. Its own items open at most once.
          const aboutHooks = row.kind === "hook-failed" || row.kind === "hook-chain";
          return yield* hooksFor("post-attention", row.thread_id, event, cause, {
            data: {
              attention: joinedItemView(row),
              ...(requestId === undefined ? {} : { requestId }),
            },
            maxDepth: aboutHooks ? MAX_HOOK_DEPTH : Infinity,
          });
        }),
      ),
    ],
    queries: {
      [HOOK_LIST]: query(HookList, (input) =>
        Effect.gen(function* () {
          // The project as `regent roles` finds it from `--project` or the cwd.
          const scope = (yield* ask(ROLE_LIST, input)) as RoleListResult;
          const config = Config.load(options.configDir);
          return { project: scope.project, ...allHooks(config, scope.project ?? undefined) };
        }),
      ),
      [HOOK_TEST]: query(HookTest, (input) =>
        Effect.gen(function* () {
          const { event, ...where } = input;
          const thread = (yield* ask(THREAD_RESOLVE, where)) as ThreadView;
          const label = qualifiedName(thread);
          const data = yield* testData(event, thread.id, label);
          const set = threadHooks(Config.load(options.configDir), thread);
          const hooks: Array<HookPreview> = [];
          for (const hook of set.hooks.filter((each) => each.event === event)) {
            const built = yield* payloadOf({
              event,
              name: hook.name,
              threadId: thread.id,
              depth: 0,
              ...data,
            });
            hooks.push({ ...hook, cwd: built.cwd, input: built.payload });
          }
          return { event, threadId: thread.id, hooks, problems: set.problems };
        }),
      ),
    },
    effects: {
      // Replay-safe: a hook runs at least once, so the verbs it calls are safe to repeat.
      [HOOK_RUN_EFFECT]: effect(HookRunPayload, {
        processBound: false,
        // A `pre-start` runs on the Thread's own queue.
        outlives: {
          attach: "A pre-start hook that asked for this attach finishes first.",
          archive: "A pre-start hook finishes, as a post- hook does.",
        },
        execute: ({ payload }) => runHook(payload),
      }),
      [HOOK_CHAIN_EFFECT]: effect(HookChainPayload, {
        processBound: false,
        execute: ({ payload }) =>
          Effect.succeed({
            type: HOOK_CHAIN_STOPPED,
            ...(payload.threadId === null ? {} : { threadId: payload.threadId }),
            payload,
            // Still past the cap, so the item this raises runs no hooks either.
            hook: payload.principal,
          }),
      }),
    },
    commands: {
      [HookFinishedCommand.name]: command(HookFinishedCommand, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const finished = newEvent(HookFinished, payload);
          const cause = failedCause(payload, payload.threadId);
          if (payload.ok) {
            const resolved = yield* resolveAttention(
              sql,
              { causeKeys: [cause] },
              `Hook "${payload.name}" succeeded.`,
            );
            yield* stage([finished, ...resolved]);
            return {};
          }
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "hook-failed",
            threadId: payload.threadId,
            causeKey: cause,
            summary: `Hook "${payload.name}" (${payload.event}) failed for ${payload.label}: ${payload.detail ?? "no reason given"}`,
            hint: `${payload.event === "pre-start" ? "The Thread started without it. " : ""}Fix the hook in ${payload.source}${payload.key === undefined ? "" : ` at ${payload.key}`}. This clears when it next succeeds for ${payload.label}, or when the daemon restarts.`,
          });
          yield* stage([finished, ...raised.events]);
          return {};
        }),
      ),
      [HOOK_CHAIN_STOPPED]: command(HookChainStopped, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "hook-chain",
            threadId: payload.threadId,
            // One item for every chain, so a post-attention hook that starts a chain on a new
            // Thread each time cannot raise items without end.
            causeKey: "hook-chain",
            summary: `Regent ran no ${payload.event} hooks for ${payload.label}: ${payload.principal.depth} hooks in a row each caused the next, past the limit of ${MAX_HOOK_DEPTH}. The chain: ${payload.principal.chain.join("; ")}.`,
            hint: "Change the hooks in the chain so one does not cause the event that runs another. This clears when the daemon restarts.",
          });
          yield* stage(raised.events);
          return {};
        }),
      ),
    },
  };
});
