/**
 * Lifecycle Hooks (ADR-0015): commands from Ben's `config.toml` that run after something happens
 * to a Thread, with a JSON account of it on stdin.
 *
 * - When. A reaction to the event (`Module.reactions`) enqueues one effect per Hook in the
 *   transaction that commits the event, reading the config then. The effect runs it after commit,
 *   so a Hook runs at least once: a Daemon that dies mid-run replays it. A Thread's Hooks share one
 *   effect queue of their own (`hooks:<thread id>`), so they run in event order, never hold back
 *   the Thread's deliveries, and run alongside other Threads' Hooks.
 * - Who. Each run gets a credential (`HookRuns.ts`), so its `regent` calls act as `hook:<name>`
 *   at the event's causation depth plus one. Past {@link MAX_HOOK_DEPTH}, no Hook runs and one
 *   Attention item names the chain.
 * - Failure. A non-zero exit or a timeout raises one Attention item per Hook and Thread, resolved
 *   when that Hook next succeeds for that Thread.
 *
 * Prior art: t3code has no user lifecycle hooks. Worktrunk's `post-` hooks run in the background
 * after their event, from user config; regent reads the same `argv | script | named table`
 * shapes. Deviations from Worktrunk: a named table's commands run one after another, not
 * concurrently, so one Thread's Hooks keep their order; a failed Hook raises an Attention item
 * rather than writing a log line; and the input is JSON on stdin (as Claude Code's hooks), not
 * template variables.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Resolves the Hook's cwd and home synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ATTENTION_OPENED,
  type AttentionRow,
  openAttention,
  resolveAttention,
  threadLabel,
  toItemView,
} from "../attention/attention.ts";
import { ATTACH_RUNNING } from "../attach/AttachModule.ts";
import { ATTACH_ENDED, principalOf } from "../attach/detach.ts";
import type { EndedAttach } from "../attach/operations.ts";
import * as Config from "../config/Config.ts";
import type { AttachmentRow } from "../headless/decisions.ts";
import {
  type Command,
  command,
  DaemonEngine,
  DaemonSocketPath,
  effect,
  HookPrincipal,
  type ModuleFactory,
  type NewEffect,
  type StoredEvent,
} from "../engine/Module.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { hookEnv } from "../env.ts";
import { REQUEST_ENDED } from "../requests/requests.ts";
import { THREAD_ARCHIVED, THREAD_CREATED } from "../threads/ThreadsModule.ts";
import { HOOK_CREDENTIAL_VARIABLE, HookRuns } from "./HookRuns.ts";
import type { HookRunner } from "./HookRunner.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Events at a greater causation depth run no Hooks. */
const MAX_HOOK_DEPTH = 8;
const POST_TIMEOUT_MS = 60_000;

const HOOK_RUN_EFFECT = "hook.run";
const HOOK_CHAIN_EFFECT = "hook.chain";
const HOOK_FINISHED = "hook.finished";
const HOOK_CHAIN_STOPPED = "hook.chain-stopped";

/** What one Hook run needs, fixed when its event commits. */
const HookRunPayload = Schema.Struct({
  event: Config.HookEvent,
  name: Schema.String,
  argv: Schema.Array(Schema.String),
  source: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  /** The event's causation depth: 0 when Ben, an agent, or regent caused it. */
  depth: Schema.Number,
  chain: Schema.Array(Schema.String),
  /** `project/name`, or `regent` for an event about no Thread. */
  label: Schema.String,
  requestId: Schema.optionalKey(Schema.String),
  attention: Schema.optionalKey(Schema.Unknown),
  /** The Attach whose TUI opened or closed: the Thread's own, or its Parent's. */
  attach: Schema.optionalKey(Schema.Unknown),
});
type HookRunPayload = typeof HookRunPayload.Type;

const HookChainPayload = Schema.Struct({
  event: Config.HookEvent,
  threadId: Schema.NullOr(Schema.String),
  label: Schema.String,
  /** The Hook whose command caused the event. */
  principal: HookPrincipal,
});

const HookFinished = commandOperation(HOOK_FINISHED, {
  payload: Schema.Struct({
    event: Config.HookEvent,
    name: Schema.String,
    source: Schema.String,
    threadId: Schema.NullOr(Schema.String),
    label: Schema.String,
    ok: Schema.Boolean,
    detail: Schema.optionalKey(Schema.String),
  }),
  result: NoResult,
});

const HookChainStopped = commandOperation(HOOK_CHAIN_STOPPED, {
  payload: HookChainPayload,
  result: NoResult,
});

const failedCause = (event: string, name: string, threadId: string | null) =>
  `hook-failed:${event}:${name}:${threadId ?? "regent"}`;

/** A Thread's Hook queue, apart from its own effects. */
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

  const labelOf = (threadId: string | null) =>
    threadLabel(sql, threadId).pipe(Effect.map((label) => label ?? threadId ?? "regent"));

  /** The effects that run `event`'s Hooks for a Thread, or stop the chain past the depth cap. */
  const hooksFor = Effect.fn("HooksModule.hooksFor")(function* (
    event: Config.HookEvent,
    threadId: string | null,
    stored: StoredEvent,
    cause: Command,
    how: {
      readonly data?: Pick<HookRunPayload, "requestId" | "attention" | "attach">;
      readonly maxDepth?: number;
      /** The Hook the event's causation runs back to, when not the command's own sender. */
      readonly hook?: HookPrincipal | undefined;
    } = {},
  ) {
    const settings = Config.load(options.configDir).settings;
    if ("problem" in settings) {
      yield* Effect.logWarning("No Hooks ran: config.toml is invalid", {
        event,
        problem: Config.formatProblem(settings),
      });
      return [];
    }
    const hooks = settings.hooks.filter((hook) => hook.event === event);
    if (hooks.length === 0) return [];
    const label = yield* labelOf(threadId);
    // One event can run Hooks for several Threads (a Parent's Children).
    const id = `${cause.commandId}:${stored.sequence}:${threadId ?? "regent"}`;
    const principal = how.hook ?? cause.hook;
    const depth = Math.min(principal?.depth ?? 0, how.maxDepth ?? Infinity);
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
      threadId: queueOf(threadId),
      payload: {
        event,
        name: hook.name,
        argv: hook.argv,
        source: hook.source,
        threadId,
        depth,
        chain: principal?.chain ?? [],
        label,
        ...how.data,
      } satisfies HookRunPayload,
    }));
  });

  const show = (threadId: string) => engine.query("thread.show", { ref: threadId });

  /** The Thread's Workspace, or, once it is gone, its Project's root, or else the home directory. */
  const cwdOf = (thread: unknown) => {
    const view = thread as { readonly cwd?: string; readonly project?: string } | null;
    if (view?.cwd !== undefined && NodeFS.existsSync(view.cwd)) return view.cwd;
    const project = Config.load(options.configDir).projects.find(
      (candidate) => candidate.name === view?.project,
    );
    return project?.root ?? NodeOS.homedir();
  };

  /** The JSON a Hook reads on stdin, built when it runs: the Thread as `regent show` gives it now. */
  const payloadOf = Effect.fn("HooksModule.payloadOf")(function* (run: HookRunPayload) {
    const thread = run.threadId === null ? null : yield* show(run.threadId);
    const parentId = (thread as { readonly parent?: string | null } | null)?.parent ?? null;
    const parent = parentId === null ? null : yield* show(parentId);
    const request =
      run.requestId === undefined
        ? {}
        : { request: yield* engine.query("request.get", { requestId: run.requestId }) };
    const attention = run.attention === undefined ? {} : { attention: run.attention };
    const attach = run.attach === undefined ? {} : { attach: run.attach };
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
        depth: run.depth,
      },
      cwd: cwdOf(thread),
    };
  });

  const runHook = Effect.fn("HooksModule.runHook")(function* (run: HookRunPayload) {
    const principal: HookPrincipal = {
      name: run.name,
      depth: run.depth + 1,
      chain: [...run.chain, `${run.event} ${run.label} → hook:${run.name}`],
    };
    const built = yield* Effect.result(payloadOf(run));
    const outcome =
      built._tag === "Failure"
        ? {
            ok: false as const,
            detail: `regent could not build its input: ${String((built.failure as { message?: string }).message ?? built.failure)}`,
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
                timeoutMs: POST_TIMEOUT_MS,
              });
            }),
          );
    return {
      type: HOOK_FINISHED,
      ...(run.threadId === null ? {} : { threadId: run.threadId }),
      payload: {
        event: run.event,
        name: run.name,
        source: run.source,
        threadId: run.threadId,
        label: run.label,
        ok: outcome.ok,
        ...(outcome.ok ? {} : { detail: outcome.detail }),
      },
      hook: principal,
    };
  });

  /**
   * A Thread's TUI opened or closed: its own Hooks, then each live Child's parent Hooks, at the
   * causation depth of whoever asked for the Attach or the Detach. The wrapper's report that
   * records the change speaks for no one, so the depth comes from the Attach's record.
   */
  const modeChanged = Effect.fn("HooksModule.modeChanged")(function* (
    change: "attach" | "detach",
    threadId: string,
    stored: StoredEvent,
    cause: Command,
    attach: Record<string, unknown>,
    hook: HookPrincipal | undefined,
  ) {
    const how = { data: { attach }, hook };
    const own = yield* hooksFor(`post-${change}`, threadId, stored, cause, how);
    const children = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM threads
      WHERE parent = ${threadId} AND archived_at IS NULL
      ORDER BY created_at, thread_id
    `;
    const followers = [];
    for (const child of children) {
      followers.push(
        ...(yield* hooksFor(`post-parent-${change}`, child.thread_id, stored, cause, how)),
      );
    }
    return [...own, ...followers];
  });

  return {
    name: "hooks",
    reactions: {
      [THREAD_CREATED]: (event, cause) =>
        hooksFor(
          "post-create",
          (event.payload as { readonly threadId: string }).threadId,
          event,
          cause,
        ),
      [THREAD_ARCHIVED]: (event, cause) =>
        hooksFor("post-archive", event.threadId ?? null, event, cause),
      [REQUEST_ENDED]: Effect.fn("HooksModule.requestEnded")(function* (event, cause) {
        const requestId = (event.payload as { readonly requestId: string }).requestId;
        const rows = yield* sql<{ readonly responder: string }>`
          SELECT responder FROM requests WHERE request_id = ${requestId}
        `;
        const responder = rows[0]?.responder;
        if (responder === undefined) return [];
        return yield* hooksFor("post-request-end", responder, event, cause, {
          data: { requestId },
        });
      }),
      [ATTACH_RUNNING]: Effect.fn("HooksModule.attachRunning")(function* (event, cause) {
        if (event.threadId === undefined) return [];
        const row = (yield* sql<AttachmentRow>`
          SELECT * FROM attachments WHERE thread_id = ${event.threadId}
        `)[0];
        if (row === undefined) return [];
        const attach = {
          id: row.attach_id,
          requestedBy: row.requested_by,
          origin: row.origin,
          block: row.block,
        };
        return yield* modeChanged(
          "attach",
          event.threadId,
          event,
          cause,
          attach,
          principalOf(row.hook),
        );
      }),
      [ATTACH_ENDED]: (event, cause) => {
        const ended = (event.payload as { readonly attach?: EndedAttach }).attach;
        // An Attach whose TUI never ran changed no Mode a Hook follows.
        if (event.threadId === undefined || ended?.ran !== true) return Effect.succeed([]);
        const { ran: _ran, hook, ...attach } = ended;
        return modeChanged("detach", event.threadId, event, cause, attach, hook);
      },
      [ATTENTION_OPENED]: Effect.fn("HooksModule.attentionOpened")(function* (event, cause) {
        const itemId = (event.payload as { readonly itemId: string }).itemId;
        const rows = yield* sql<AttentionRow & { readonly label: string | null }>`
          SELECT a.*, t.project || '/' || t.name AS label FROM attention_items a
          LEFT JOIN threads t ON t.thread_id = a.thread_id
          WHERE a.item_id = ${itemId}
        `;
        const row = rows[0];
        if (row === undefined) return [];
        // An item about Hooks runs post-attention even past the depth cap, so Ben hears of it, but
        // at the cap, so nothing that Hook causes runs another. Its own items open at most once.
        const aboutHooks = row.kind === "hook-failed" || row.kind === "hook-chain";
        return yield* hooksFor("post-attention", row.thread_id, event, cause, {
          data: { attention: toItemView(row, row.label) },
          maxDepth: aboutHooks ? MAX_HOOK_DEPTH : Infinity,
        });
      }),
    },
    effects: {
      // Replay-safe: a Hook runs at least once, so the verbs it calls are safe to repeat.
      [HOOK_RUN_EFFECT]: effect(HookRunPayload, {
        processBound: false,
        execute: ({ payload }) => runHook(payload),
      }),
      [HOOK_CHAIN_EFFECT]: effect(HookChainPayload, {
        processBound: false,
        execute: ({ payload }) =>
          Effect.succeed({
            type: HOOK_CHAIN_STOPPED,
            ...(payload.threadId === null ? {} : { threadId: payload.threadId }),
            payload,
            // Still past the cap, so the item this raises runs no Hooks either.
            hook: payload.principal,
          }),
      }),
    },
    commands: {
      [HOOK_FINISHED]: command(HookFinished, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const finished = { type: HOOK_FINISHED, payload };
          const cause = failedCause(payload.event, payload.name, payload.threadId);
          if (payload.ok) {
            const resolved = yield* resolveAttention(
              sql,
              { causeKeys: [cause] },
              `Hook "${payload.name}" succeeded.`,
            );
            return { events: [finished, ...resolved] };
          }
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "hook-failed",
            threadId: payload.threadId,
            causeKey: cause,
            summary: `Hook "${payload.name}" (${payload.event}) failed for ${payload.label}: ${payload.detail ?? "no reason given"}`,
            hint: `Fix the Hook in ${payload.source}. This clears when it next succeeds for ${payload.label}, or when the Daemon restarts.`,
          });
          return { events: [finished, ...raised.events] };
        }),
      ),
      [HOOK_CHAIN_STOPPED]: command(HookChainStopped, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "hook-chain",
            threadId: payload.threadId,
            // One item for every chain, so a post-attention Hook that starts a chain on a new
            // Thread each time cannot raise items without end.
            causeKey: "hook-chain",
            summary: `regent ran no ${payload.event} Hooks for ${payload.label}: ${payload.principal.depth} Hooks in a row each caused the next, past the limit of ${MAX_HOOK_DEPTH}. The chain: ${payload.principal.chain.join("; ")}.`,
            hint: "Change the Hooks in the chain so one does not cause the event that runs another. This clears when the Daemon restarts.",
          });
          return { events: raised.events };
        }),
      ),
    },
  };
});
