/**
 * The Codex driver (ADR-0012): one `codex app-server --listen unix://…` per Thread, driven over
 * JSON-RPC (`./appServer/`). The Turn ledger comes from the app-server's own events, and Messages
 * go in through Codex's native `turn/start`, `thread/queue/add`, and `turn/steer`.
 *
 * Follows t3code's `CodexAdapterV2` (`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md:
 * - `initialize` with `experimentalApi`, then `initialized`, then `thread/start` or
 *   `thread/resume` with the cwd, model, policy, and per-thread `config` (`:925-1036`,
 *   `:8168-8296`).
 * - Thread identity reaches the stdio MCP server through `mcp_servers.<name>.env`, "because one
 *   app-server serves many threads" (`:1728-1810`); here because Codex passes no env of its own
 *   to MCP servers (Codex spike, Q3 #4).
 * - Group `item/agentMessage/delta` by active turn and item id (`:5361-5371`). Only the
 *   completed item may become a final reply.
 * - `turn/completed{status}` ends a turn; a `completed` status counts as interrupted when regent
 *   asked for the interrupt (`:503-516`, `:7969-7973`).
 * - `turn/steer{expectedTurnId}` steers the running turn (`:8921-8934`). An interrupt that
 *   finds a turn starting waits for its `turn/started` (`:9395-9405`).
 * - Approvals are held as pending server requests until answered; `acceptForSession` covers
 *   "allow for the session" (`:6448-6670`). Codex settles a pending request itself at a turn's
 *   end, and the protocol then interrupts its handler (`protocol.ts` `releaseResolvedRequest`),
 *   which reports it withdrawn.
 * - Background terminals are stopped through `thread/backgroundTerminals/*` (`:3222-3260`).
 * - A request with no answer within `CODEX_APP_SERVER_REQUEST_DEADLINE` fails, and its outcome
 *   is unknown (`:635`, `:2377-2389`). regent puts the deadline on every request.
 * Deviations:
 * - One app-server per Thread on a unix socket, not one over stdio for every thread, so a TUI
 *   can join it (ADR-0012).
 * - regent's prompts go as `turn/start` when idle and `thread/queue/add` while a turn runs, so
 *   Codex's persistent queue implements the `queue` delivery mode. t3code queues in its own
 *   orchestrator. Every regent prompt is tagged `turnTrigger: "regent"` and
 *   `clientUserMessageId: "regent:<delivery id>"` (`codexPromptId`), which a restarted daemon
 *   can rebuild to find the prompt in the thread's turns or queue (ADR-0017). A turn that
 *   starts while regent has nothing waiting is reported once its first item shows whose it is:
 *   The user's (`byHuman`) when it opens with input from another client (an attached TUI), Codex's
 *   own otherwise.
 * - An interrupt also removes regent's queued prompts first (reported `input-dropped`) and then
 *   stops the turn's background terminals with `thread/backgroundTerminals/clean`, the method
 *   behind the TUI's `/stop`: Codex leaves an interrupted command running (Codex spike, Q1 #1d).
 *   If any is left, the interrupt fails, and the Supervisor kills the app-server instead.
 * - A steer is read when Codex echoes it as a `userMessage` with its `clientUserMessageId`.
 *   t3code follows no steer past `turn/steer`'s answer. Codex loses a steer its turn ended
 *   without echoing, so the driver reports it `input-dropped` and the inbox requeues it (#338).
 * - Each start names the thread `regent <project>/<name>` (`thread/name/set`), which also
 *   persists a new thread's rollout, so a TUI can resume it before its first turn.
 * - Attach (#60) opens `codex resume <id> --remote <socket>` on the running app-server
 *   (`attachEndpoint`), a second client of it: t3code has no TUI. A turn that ends
 *   `interrupted` without regent asking was the user's Esc in that TUI (`turn-ended.byHuman`).
 * - Headless only answers what the user can answer later: MCP elicitations and `request_user_input`
 *   are cancelled and reported, as the pi driver cancels extension dialogs.
 * - regent's instructions and the role's (#844) go as `developerInstructions`, which persist with
 *   the thread, in place of t3code's per-turn `additionalContext`. Only `thread/start`, `resume`
 *   and `fork` take them (`turn/start` has no such field), so a role edited while the app-server
 *   runs reaches the thread at its next launch: the driver has no `setRoleInstructions` (#848).
 * - The Thread's effort (#808) goes as `model_reasoning_effort` on start and resume and `effort`
 *   on every `turn/start`, as t3code's does; `regent set` changes it from the next turn, and a
 *   cleared one restarts the app-server when idle.
 */
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { sessionInstructions } from "../adapters/AgentLink.ts";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  ASK_REDIRECT,
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  type HeadlessProcess,
  InputRefused,
  notLive,
  type ProcessExit,
  type PromptInput,
  SessionLost,
  type StartSpec,
  type TurnOutcome,
} from "../headless/Driver.ts";
import type { SelectedSkill } from "../headless/mentions.ts";
import { processStart } from "../headless/processIdentity.ts";
import { COMPILE_CACHE_VARIABLES } from "../compileCache.ts";
import { entryFile } from "../regentFiles.ts";
import { BUILD_VERSION } from "../protocol.ts";
import { hiddenAgentMessage } from "./agentMessage.ts";
import * as CodexError from "./appServer/errors.ts";
import type {
  CodexAppServerIncomingNotification,
  CodexAppServerIncomingRequest,
} from "./appServer/protocol.ts";
import { type AppServer, type AppServerOptions, startAppServer } from "./appServer/transport.ts";
import {
  codexFailure,
  mergeRateLimits,
  type RateLimitSnapshot,
  readRateLimits,
} from "./failure.ts";
import { CODEX_HARNESS } from "./harness.ts";
import { buildAppServerArgs } from "./launch.ts";
import { codexPolicy } from "./policy.ts";

/** The name of regent's MCP server in the thread's config. */
export const CODEX_MCP_SERVER = "regent";

/** regent's Codex adapter, a stdio MCP server, run by the daemon's own Node. */
const CODEX_ADAPTER_SERVER = entryFile("codexAdapter");

/** The `clientUserMessageId` prefix that marks regent's own prompts. */
const REGENT_INPUT_PREFIX = "regent:";

/** The `clientUserMessageId` regent gives the prompt or steer that carries this delivery. */
export const codexPromptId = (deliveryId: string): string => `${REGENT_INPUT_PREFIX}${deliveryId}`;
/** Whether a `clientUserMessageId` is one regent gave. */
export const isRegentPrompt = (clientId: string): boolean =>
  clientId.startsWith(REGENT_INPUT_PREFIX);
/**
 * How long a request may wait for its answer, as t3code's `CODEX_APP_SERVER_REQUEST_DEADLINE`
 * (`CodexAdapterV2.ts:635`). An unanswered prompt's fate is unknown, so the Supervisor stops the
 * app-server and its exit settles the delivery.
 */
const REQUEST_DEADLINE = Duration.minutes(2);
/** How long an interrupt waits for a turn regent just started to report `turn/started`. */
const TURN_START_WAIT = Duration.seconds(10);
/** How long a usage-limited turn's end waits for `account/rateLimits/read` to give its reset. */
const RATE_LIMITS_READ_WAIT = Duration.seconds(10);
/** How long a prompt waits to learn its skills' paths, before it goes as text. */
const SKILLS_TIMEOUT = Duration.seconds(10);
const TOOL_SUMMARY_MAX_CHARS = 200;

export const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? (value as Record<string, unknown>)[key] : undefined;
export const stringField = (value: unknown, key: string): string | undefined => {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
};

const textInput = (text: string): CodexInput => ({
  text,
  items: [{ type: "text", text, text_elements: [] }],
});

/** The text Codex is given, and the input items that carry it. */
interface CodexInput {
  readonly text: string;
  readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** Skills Codex lists, each as the one entry it can be. */
interface ListedSkill {
  readonly name: string;
  readonly path: string;
}

/** The enabled skills in a `skills/list` answer. */
const enabledSkills = (listed: unknown): ReadonlyArray<ListedSkill> => {
  const items = (value: unknown, key: string): ReadonlyArray<unknown> => {
    const found = field(value, key);
    return Array.isArray(found) ? found : [];
  };
  return items(listed, "data")
    .flatMap((folder) => items(folder, "skills"))
    .flatMap((item): ReadonlyArray<ListedSkill> => {
      const name = stringField(item, "name");
      const path = stringField(item, "path");
      return name === undefined || path === undefined || field(item, "enabled") === false
        ? []
        : [{ name, path }];
    });
};

/** The skill its author selected, or undefined when Codex has none or several it could be. */
const chosenSkill = (
  listed: ReadonlyArray<ListedSkill>,
  { name, path }: SelectedSkill,
): ListedSkill | undefined => {
  const found = listed.filter(
    (skill) => skill.name === name && (path === undefined || skill.path === path),
  );
  return found.length === 1 ? found[0] : undefined;
};

/** A request's failure: Codex's, or the driver's own (a refused send, or no answer in time). */
type CodexFailure = CodexError.CodexAppServerError | DriverError;

/** A Codex error as the driver's; a refused send (`handOver`) is one already. */
const toDriverError =
  (operation: string) =>
  (error: CodexFailure): DriverError =>
    error._tag === "DriverError" ? error : new DriverError({ operation, detail: error.message });

const isRequestError = (error: unknown): error is CodexError.CodexAppServerRequestError =>
  Predicate.isTagged(error, "CodexAppServerRequestError");

/**
 * A prompt's or steer's failure after its send: Codex's error reply is a refusal, which holds
 * nothing of the input (ADR-0017); anything else, such as no answer, leaves its fate unknown.
 */
const toInputError =
  (operation: string) =>
  (error: CodexFailure): DriverError | InputRefused =>
    isRequestError(error)
      ? new InputRefused({ operation, detail: error.errorMessage })
      : toDriverError(operation)(error);

/** Codex cannot find the thread: no rollout for its id. */
export const isThreadMissing = (error: CodexFailure) =>
  isRequestError(error) && /not found|no rollout/i.test(error.errorMessage);

/** Codex's writer lock: another app-server or TUI holds the thread. */
const isWriterLocked = (error: CodexFailure) =>
  isRequestError(error) && /active writer/i.test(error.errorMessage);

/** The request needs a running turn and there is none (`no active turn to …`). */
const isNoActiveTurn = (error: CodexFailure) =>
  isRequestError(error) && /no active turn|expected.*turn|turn.*mismatch/i.test(error.errorMessage);

/** What Codex's approval requests carry, for the approval the user reads. */
const approvalRequest = (
  request: CodexAppServerIncomingRequest,
  fileChanges: ReadonlyMap<string, ReadonlyArray<string>>,
): ApprovalRequest | undefined => {
  const params = request.params;
  const requestId = String(request.id);
  const reason = stringField(params, "reason");
  const withReason = reason === undefined ? {} : { reason };
  switch (request.method) {
    case "item/commandExecution/requestApproval": {
      const command = stringField(params, "command");
      const cwd = stringField(params, "cwd");
      return {
        requestId,
        tool: "command",
        input: {
          ...(command === undefined ? {} : { command }),
          ...(cwd === undefined ? {} : { cwd }),
        },
        suggestions: [],
        title:
          command === undefined ? "Codex wants to run a command" : `Codex wants to run: ${command}`,
        ...withReason,
      };
    }
    case "item/fileChange/requestApproval": {
      const files = fileChanges.get(stringField(params, "itemId") ?? "") ?? [];
      const grantRoot = stringField(params, "grantRoot");
      return {
        requestId,
        tool: "fileChange",
        input: { files, ...(grantRoot === undefined ? {} : { grantRoot }) },
        suggestions: [],
        title:
          files.length === 0
            ? "Codex wants to change files"
            : `Codex wants to change ${files.join(", ")}`,
        ...withReason,
        ...(grantRoot === undefined ? {} : { blockedPath: grantRoot }),
      };
    }
    case "item/permissions/requestApproval":
      return {
        requestId,
        tool: "permissions",
        input: field(params, "permissions") ?? {},
        suggestions: [],
        title: "Codex asks for more permissions",
        ...withReason,
      };
    default:
      return undefined;
  }
};

/** The user's answer as the reply Codex's request expects. */
const approvalReply = (request: CodexAppServerIncomingRequest, answer: ApprovalAnswer): unknown => {
  if (request.method === "item/permissions/requestApproval") {
    if (answer.decision === "deny") return { permissions: {}, scope: "turn" };
    const requested = field(request.params, "permissions");
    const granted = Object.fromEntries(
      ["network", "fileSystem"].flatMap((key) => {
        const value = field(requested, key);
        return value === null || value === undefined ? [] : [[key, value]];
      }),
    );
    return { permissions: granted, scope: answer.scope === "session" ? "session" : "turn" };
  }
  if (answer.decision === "deny") return { decision: "decline" };
  return { decision: answer.scope === "session" ? "acceptForSession" : "accept" };
};

/** The paths a file-change item touches. */
const changedPaths = (item: unknown): ReadonlyArray<string> => {
  const changes = field(item, "changes");
  return Array.isArray(changes)
    ? changes.map((change) => stringField(change, "path")).filter(Predicate.isString)
    : [];
};

/** A tool item's name and summary, for peek. */
const toolActivity = (item: unknown): { tool: string; summary: string } | undefined => {
  switch (stringField(item, "type")) {
    case "commandExecution":
      return { tool: "command", summary: stringField(item, "command") ?? "" };
    case "fileChange":
      return { tool: "fileChange", summary: changedPaths(item).join(", ") };
    case "mcpToolCall":
      return {
        tool: `${stringField(item, "server") ?? "mcp"}.${stringField(item, "tool") ?? "tool"}`,
        summary: "",
      };
    case "webSearch":
      return { tool: "webSearch", summary: stringField(item, "query") ?? "" };
    case "dynamicToolCall":
      return { tool: stringField(item, "tool") ?? "tool", summary: "" };
    default:
      return undefined;
  }
};

const itemFailed = (item: unknown) => {
  const status = stringField(item, "status");
  return status === "failed" || status === "declined";
};

/** The handshake every client of an app-server opens with. */
export const initializeAppServer = <E>(server: {
  readonly request: (method: string, params?: unknown) => Effect.Effect<unknown, E>;
  readonly notify: AppServer["notify"];
}) =>
  server
    .request("initialize", {
      clientInfo: { name: "regent", title: "regent", version: BUILD_VERSION },
      capabilities: { experimentalApi: true },
    })
    .pipe(Effect.andThen(server.notify("initialized")));

/** Starts the app-server a process runs on: the real one, or a test's scripted one. */
export type AppServerFactory = (
  options: AppServerOptions,
) => Effect.Effect<AppServer, CodexError.CodexAppServerError, Scope.Scope>;

export interface CodexDriverOptions {
  /** The `codex` CLI. Defaults to `codex` on PATH. */
  readonly command?: string;
  /**
   * Starts the app-server, as the Claude driver's `query` option starts Claude. Defaults to a
   * `codex app-server` process on a unix socket (`./appServer/transport.ts`).
   */
  readonly appServer?: AppServerFactory;
  /** The adapter's MCP server command line. Defaults to the repo's, on the daemon's Node. */
  readonly adapter?: { readonly command: string; readonly args: ReadonlyArray<string> };
}

/** The per-thread `config` for `thread/start` and `thread/resume`. */
const threadConfig = (
  spec: StartSpec,
  effort: string | undefined,
  adapter: { readonly command: string; readonly args: ReadonlyArray<string> },
) => {
  const adapterEnv: Record<string, string> = { REGENT_HEADLESS: "1" };
  // Codex passes a stdio MCP server only a few of its own variables, so the compile cache's go
  // with the Thread's, for the adapter's cache to follow the CLI's (#931).
  for (const key of [
    "REGENT_THREAD",
    "REGENT_TOKEN",
    "REGENT_SOCKET",
    ...COMPILE_CACHE_VARIABLES,
  ]) {
    const value = spec.env[key];
    if (value !== undefined) adapterEnv[key] = value;
  }
  // The agent's shells inherit the app-server's env, but Codex's default shell policy drops
  // `*TOKEN*` variables, and the user's may drop more, so `regent` there could not prove its Thread
  // (#234, `../cli/shellIdentity.ts`). t3code passes its `T3CODE_THREAD_ID` to Codex shells the
  // same way (`CodexAdapterV2.ts:1792`, latest main).
  const shellEnv: Record<string, string> = {};
  for (const key of ["REGENT_THREAD", "REGENT_TOKEN"]) {
    const value = spec.env[key];
    if (value !== undefined) shellEnv[`shell_environment_policy.set.${key}`] = value;
  }
  return {
    ...(effort === undefined ? {} : { model_reasoning_effort: effort }),
    ...shellEnv,
    [`mcp_servers.${CODEX_MCP_SERVER}`]: {
      command: adapter.command,
      args: [...adapter.args],
      env: adapterEnv,
    },
  };
};

export const makeCodexDriver = (options: CodexDriverOptions = {}): HeadlessDriver => ({
  start: Effect.fn("CodexDriver.start")(function* (spec) {
    const model = spec.model;
    // Codex keeps the model with a thread but not the effort (Codex spike, Q2 #5), so it goes on
    // every start, resume, and turn. A new one from `regent set` applies from the next turn (#808).
    let effort = spec.effort;
    const policy = codexPolicy(spec.permissionMode);
    const adapter = options.adapter ?? {
      command: process.execPath,
      args: [CODEX_ADAPTER_SERVER],
    };

    // Each event is an Effect the events Stream runs in order, so a failed turn's end can ask
    // Codex for its reset on the consumer's fiber. The notification handler runs on the
    // protocol's reader, which must stay free to read the answer.
    const out = yield* Queue.unbounded<Effect.Effect<DriverEvent>, Cause.Done>();
    const emitLater = (event: Effect.Effect<DriverEvent>) =>
      Queue.offer(out, event).pipe(Effect.asVoid);
    const emit = (event: DriverEvent) => emitLater(Effect.succeed(event));

    /** The Codex thread this process runs, once started or resumed. */
    let threadId: string | undefined;
    /** The running turn, from `turn/started` to `turn/completed`. */
    let activeTurnId: string | undefined;
    /** regent sent `turn/start` and its turn has not started yet. */
    let startingTurn = false;
    let turnStarted = yield* Deferred.make<void>();
    /** regent's prompts in Codex's queue: queued submission id to ref. */
    const regentQueued = new Map<string, string>();
    /**
     * Steers sent into a running turn that Codex has not read yet, by ref: the turn each was
     * sent into, and whether Codex has answered the request.
     */
    const pendingSteers = new Map<string, { readonly turnId: string; answered: boolean }>();
    /** The refs of regent's prompts and steers this turn read. */
    let turnRefs: Array<string> = [];
    let final: { readonly text: string; readonly nativeId?: string } | undefined;
    // A display decision can arrive after provisional text. Never stream this item again.
    const hiddenItems = new Set<string>();
    let interruptRequested = false;
    /**
     * The running turn started while regent had nothing waiting: the user's from a TUI, or Codex's
     * own. Its `turn-started` waits for the turn's first item, whose `clientId` tells which.
     */
    let unannounced = false;
    /** The paths each file-change item touches, for its approval. */
    const fileChanges = new Map<string, ReadonlyArray<string>>();
    /**
     * A TUI shares the process (#60). Its approvals and dialogs are the user's to answer there: every
     * client gets the request (Codex spike, Q4 #4), so the driver reports none and waits for
     * `serverRequest/resolved`.
     */
    let tuiAttached = false;
    /** Approvals waiting for the user, by request id. */
    const approvals = new Map<string, Deferred.Deferred<ApprovalAnswer>>();
    /** The account's rate limits, merged from Codex's sparse updates. */
    let rateLimits: RateLimitSnapshot | undefined;
    /** The running turn's error that Codex will not retry, from its `error` notification. */
    let finalError: unknown;

    /** Whether a notification is about this Thread's Codex thread, not a subagent's. */
    const isThisThread = (params: unknown) => {
      const id = stringField(params, "threadId");
      return id === undefined || id === threadId;
    };

    const onNotification = Effect.fn("CodexDriver.onNotification")(function* (
      notification: CodexAppServerIncomingNotification,
    ) {
      const params = notification.params;
      if (!isThisThread(params)) return;
      switch (notification.method) {
        case "turn/started": {
          const turnId = stringField(field(params, "turn"), "id");
          if (turnId === undefined || activeTurnId !== undefined) return;
          // A turn regent started or queued is regent's at once; any other waits for its input.
          unannounced = !startingTurn && regentQueued.size === 0;
          activeTurnId = turnId;
          startingTurn = false;
          turnRefs = [];
          final = undefined;
          finalError = undefined;
          yield* Deferred.succeed(turnStarted, undefined);
          if (unannounced) return;
          return yield* emit({ type: "turn-started" });
        }
        case "item/started": {
          const item = field(params, "item");
          if (unannounced) {
            // The user's input carries their client's id (the TUI's); Codex's own turn carries none.
            const clientId =
              stringField(item, "type") === "userMessage"
                ? stringField(item, "clientId")
                : undefined;
            unannounced = false;
            yield* emit(
              clientId !== undefined && !isRegentPrompt(clientId)
                ? { type: "turn-started", byHuman: true }
                : { type: "turn-started" },
            );
          }
          if (stringField(item, "type") === "userMessage") {
            const clientId = stringField(item, "clientId");
            if (clientId === undefined || !isRegentPrompt(clientId)) return;
            turnRefs.push(clientId);
            for (const [id, ref] of regentQueued) if (ref === clientId) regentQueued.delete(id);
            if (pendingSteers.delete(clientId)) {
              return yield* emit({ type: "steer-read", ref: clientId });
            }
            return;
          }
          const id = stringField(item, "id");
          if (stringField(item, "type") === "agentMessage") {
            if (
              id &&
              activeTurnId !== undefined &&
              stringField(params, "turnId") === activeTurnId &&
              hiddenAgentMessage(item)
            ) {
              hiddenItems.add(id);
            }
            return;
          }
          if (stringField(item, "type") === "fileChange") {
            fileChanges.set(id ?? "", changedPaths(item));
          }
          const activity = toolActivity(item);
          if (activity === undefined) return;
          return yield* emit({
            type: "activity",
            activity: {
              kind: "tool-started",
              ...(id === undefined ? {} : { toolId: id }),
              tool: activity.tool,
              summary: activity.summary.slice(0, TOOL_SUMMARY_MAX_CHARS),
            },
          });
        }
        case "item/agentMessage/delta": {
          if (
            activeTurnId === undefined ||
            unannounced ||
            stringField(params, "threadId") !== threadId ||
            stringField(params, "turnId") !== activeTurnId
          )
            return;
          const nativeId = stringField(params, "itemId");
          const text = stringField(params, "delta");
          if (!nativeId || !text || hiddenItems.has(nativeId)) return;
          return yield* emit({ type: "text-delta", nativeId, text });
        }
        case "item/completed": {
          const item = field(params, "item");
          // regent's context goes back with the next prompt (the registry's `driver` method).
          if (stringField(item, "type") === "contextCompaction") {
            return yield* emit({ type: "context-compacted" });
          }
          const id = stringField(item, "id");
          if (stringField(item, "type") === "agentMessage") {
            const turnId = stringField(params, "turnId");
            if (activeTurnId === undefined || (turnId !== undefined && turnId !== activeTurnId))
              return;
            const identity = id === undefined ? {} : { nativeId: id };
            if ((id !== undefined && hiddenItems.has(id)) || hiddenAgentMessage(item)) {
              if (id !== undefined) hiddenItems.add(id);
              final = undefined;
              return yield* emit({
                type: "activity",
                activity: { kind: "text", ...identity, text: "", hidden: true },
              });
            }
            const text = stringField(item, "text");
            if (text === undefined || text.length === 0) return;
            final = { ...identity, text };
            return yield* emit({ type: "activity", activity: { kind: "text", ...identity, text } });
          }
          const activity = toolActivity(item);
          if (activity === undefined) return;
          fileChanges.delete(id ?? "");
          return yield* emit({
            type: "activity",
            activity: {
              kind: "tool-ended",
              tool: activity.tool,
              ...(id === undefined ? {} : { toolId: id }),
              isError: itemFailed(item),
            },
          });
        }
        case "turn/completed": {
          const turn = field(params, "turn");
          const turnId = stringField(turn, "id");
          if (turnId === undefined || turnId !== activeTurnId) return;
          if (unannounced) {
            unannounced = false;
            yield* emit({ type: "turn-started" });
          }
          const status = stringField(turn, "status");
          const outcome: TurnOutcome =
            status === "interrupted" || interruptRequested
              ? "interrupted"
              : status === "failed"
                ? "failed"
                : "completed";
          const error = field(turn, "error") ?? finalError;
          const detail = stringField(error, "message") ?? stringField(finalError, "message");
          const errorInfo = field(error, "codexErrorInfo") ?? field(finalError, "codexErrorInfo");
          finalError = undefined;
          // Interrupted without regent asking, while a TUI is on the process: the user's Esc there.
          const byHuman = status === "interrupted" && !interruptRequested && tuiAttached;
          activeTurnId = undefined;
          hiddenItems.clear();
          // Codex loses a steer the turn ended without reading (#338): the inbox requeues it. A
          // steer still unanswered is settled by its answer.
          for (const [steerRef, steer] of pendingSteers) {
            if (!steer.answered) continue;
            pendingSteers.delete(steerRef);
            yield* emit({ type: "input-dropped", ref: steerRef });
          }
          interruptRequested = false;
          turnStarted = yield* Deferred.make<void>();
          const ended = {
            type: "turn-ended" as const,
            outcome,
            finalText: final?.text,
            ...(final?.nativeId ? { finalItemId: final.nativeId } : {}),
            promptRefs: turnRefs,
            ...(outcome === "failed" && detail !== undefined ? { detail } : {}),
            ...(byHuman ? { byHuman } : {}),
          };
          if (outcome !== "failed") return yield* emit(ended);
          return yield* emitLater(
            failureOf(errorInfo).pipe(Effect.map((failure) => ({ ...ended, failure }))),
          );
        }
        case "account/rateLimits/updated":
          rateLimits = mergeRateLimits(rateLimits, field(params, "rateLimits"));
          return;
        case "error":
          // An error Codex will retry changes nothing; one it gave up on classes its turn.
          if (
            field(params, "willRetry") === false &&
            stringField(params, "turnId") === activeTurnId
          ) {
            finalError = field(params, "error");
          }
          return;
      }
    });

    /** Asks Codex for the account's rate limits. A notification during the read is newer. */
    const readLimits = Effect.suspend(() => {
      const sent = rateLimits;
      return server.request("account/rateLimits/read").pipe(
        Effect.timeout(RATE_LIMITS_READ_WAIT),
        Effect.tap((response) =>
          Effect.sync(() => {
            if (rateLimits === sent) rateLimits = mergeRateLimits(sent, readRateLimits(response));
          }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not read Codex's rate limits", {
            threadId: spec.threadId,
            cause: cause.message,
          }),
        ),
      );
    });

    /**
     * A failed turn's failure. A usage limit takes its reset from the rate-limit snapshot, or
     * from `account/rateLimits/read` when the snapshot has none (#422).
     */
    const failureOf = Effect.fn("CodexDriver.failureOf")(function* (errorInfo: unknown) {
      const failure = codexFailure(errorInfo, rateLimits, yield* Clock.currentTimeMillis);
      if (failure.class !== "usage-limit" || failure.resetsAt !== undefined) return failure;
      yield* readLimits;
      return codexFailure(errorInfo, rateLimits, yield* Clock.currentTimeMillis);
    });

    /** Server requests waiting for a person, each with its headless handling. */
    const waiting = new Map<
      string,
      { announced: boolean; readonly goHeadless: Effect.Effect<void> }
    >();

    /** Waits for a person's answer: the user's through regent when headless, or in the TUI. */
    const awaitPerson = Effect.fn("CodexDriver.awaitPerson")(function* <A>(
      requestId: string,
      reply: Deferred.Deferred<A>,
      goHeadless: Effect.Effect<void>,
      onWithdrawn: Effect.Effect<void>,
    ) {
      const entry = {
        announced: false,
        goHeadless: Effect.suspend(() => {
          entry.announced = true;
          return goHeadless;
        }),
      };
      waiting.set(requestId, entry);
      if (!tuiAttached) yield* entry.goHeadless;
      // Answered elsewhere (the TUI), or settled by Codex at the turn's end
      // (`serverRequest/resolved`): the protocol interrupts this handler.
      return yield* Deferred.await(reply).pipe(
        Effect.onInterrupt(() => (entry.announced ? onWithdrawn : Effect.void)),
        Effect.ensuring(Effect.sync(() => waiting.delete(requestId))),
      );
    });

    /** A dialog headless cannot show: cancelled and reported, unless the TUI shows it. */
    const cancelDialog = Effect.fn("CodexDriver.cancelDialog")(function* (
      request: CodexAppServerIncomingRequest,
      report: Extract<DriverEvent, { readonly type: "dialog-cancelled" }>,
      cancelled: unknown,
    ) {
      const reply = yield* Deferred.make<unknown>();
      return yield* awaitPerson(
        String(request.id),
        reply,
        Effect.gen(function* () {
          yield* Effect.logWarning("Cancelled a dialog in a headless Codex Thread", {
            threadId: spec.threadId,
            method: request.method,
          });
          yield* emit(report);
          yield* Deferred.succeed(reply, cancelled);
        }),
        Effect.void,
      );
    });

    const onRequest = Effect.fn("CodexDriver.onRequest")(function* (
      request: CodexAppServerIncomingRequest,
    ) {
      const approval = approvalRequest(request, fileChanges);
      if (approval !== undefined) {
        const answer = yield* Deferred.make<ApprovalAnswer>();
        approvals.set(approval.requestId, answer);
        const answered = yield* awaitPerson(
          approval.requestId,
          answer,
          emit({ type: "approval-requested", request: approval }),
          emit({ type: "approval-withdrawn", requestId: approval.requestId }),
        ).pipe(Effect.ensuring(Effect.sync(() => approvals.delete(approval.requestId))));
        return approvalReply(request, answered);
      }
      switch (request.method) {
        case "mcpServer/elicitation/request":
          return yield* cancelDialog(
            request,
            {
              type: "dialog-cancelled",
              method: request.method,
              title: `${stringField(request.params, "serverName") ?? "An MCP server"} asked: ${
                stringField(request.params, "message") ?? stringField(request.params, "title") ?? ""
              }`,
            },
            { action: "cancel", content: null, _meta: null },
          );
        case "item/tool/requestUserInput": {
          const questions = field(request.params, "questions");
          // A child asks its parent instead, with regent_ask (#51): each question's answer
          // says so, since the response carries no other text for the model.
          if (spec.hasParent === true) {
            const ids = Array.isArray(questions)
              ? questions.flatMap((question) => stringField(question, "id") ?? [])
              : [];
            return {
              answers: Object.fromEntries(ids.map((id) => [id, { answers: [ASK_REDIRECT] }])),
            };
          }
          // Titled by the first question, as Claude's AskUserQuestion is, so the user's list shows it.
          const asked = Array.isArray(questions)
            ? questions.flatMap((question) => stringField(question, "question") ?? [])
            : [];
          return yield* cancelDialog(
            request,
            {
              type: "dialog-cancelled",
              method: request.method,
              title: asked[0] ?? "Codex asked for input",
              ...(asked.length === 0 ? {} : { detail: asked.join("\n") }),
            },
            { answers: {} },
          );
        }
        default:
          return yield* CodexError.CodexAppServerRequestError.methodNotFound(request.method);
      }
    });

    const appServer: AppServer = yield* (options.appServer ?? startAppServer)({
      command: options.command ?? "codex",
      args: buildAppServerArgs(spec.launchArgs),
      cwd: spec.cwd,
      env: spec.env,
      onRequest,
      onNotification,
    }).pipe(Effect.mapError(toDriverError("start")));
    const server = {
      ...appServer,
      request: (method: string, params?: unknown): Effect.Effect<unknown, CodexFailure> =>
        appServer.request(method, params).pipe(
          Effect.timeoutOrElse({
            duration: REQUEST_DEADLINE,
            orElse: () =>
              Effect.fail(
                new DriverError({
                  operation: method,
                  detail: `the Codex app-server did not answer ${method} within ${Duration.format(REQUEST_DEADLINE)}`,
                }),
              ),
          }),
        ),
    };

    yield* initializeAppServer(server).pipe(Effect.mapError(toDriverError("start")));

    const threadParams = {
      ...(model === undefined ? {} : { model }),
      cwd: spec.cwd,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandbox: policy.sandbox,
      developerInstructions: sessionInstructions(CODEX_HARNESS.subagentTool, spec),
      config: threadConfig(spec, effort, adapter),
    };
    const startThread = server
      .request("thread/start", threadParams)
      .pipe(Effect.mapError(toDriverError("start a Codex thread")));
    const opened =
      spec.sessionRef === undefined
        ? yield* startThread
        : yield* server
            .request("thread/resume", {
              threadId: spec.sessionRef,
              ...threadParams,
              excludeTurns: true,
            })
            .pipe(
              Effect.catch((error): Effect.Effect<unknown, DriverError | SessionLost> => {
                if (isThreadMissing(error)) {
                  return spec.mustResume
                    ? Effect.fail(
                        new SessionLost({
                          sessionRef: spec.sessionRef!,
                          detail: `Codex has no thread ${spec.sessionRef}: ${error.message}`,
                        }),
                      )
                    : startThread;
                }
                return Effect.fail(
                  new DriverError({
                    operation: "resume the Codex thread",
                    detail: isWriterLocked(error)
                      ? `another Codex session holds thread ${spec.sessionRef} (${error.message}). Close the TUI or app-server that has it open.`
                      : error.message,
                  }),
                );
              }),
            );
    threadId = stringField(field(opened, "thread"), "id");
    if (threadId === undefined) {
      yield* server.terminate;
      return yield* new DriverError({
        operation: "start",
        detail: "Codex reported no thread id",
      });
    }
    const codexThread = threadId;
    const ran = stringField(opened, "model");
    if (ran !== undefined) yield* emit({ type: "model-reported", model: ran });
    // Names the thread in Codex's own session list. It also makes Codex write a new thread's
    // rollout, which it otherwise does at the first turn: until then, `codex resume` cannot
    // open it, and an attach before the first Message would fail (#60).
    if (spec.label !== undefined) {
      yield* server
        .request("thread/name/set", { threadId: codexThread, name: `regent ${spec.label}` })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not name the Codex thread", {
              threadId: spec.threadId,
              cause: error.message,
            }),
          ),
        );
    }

    const started = processStart(server.pid);
    if (started === undefined) {
      yield* server.terminate;
      return yield* new DriverError({
        operation: "start",
        detail: `could not read the start time of the Codex app-server (pid ${server.pid})`,
      });
    }

    /**
     * A prompt's input. Codex takes any number of skills beside the text: `$name` where the text
     * names each, and an item with its file, which also tells two of one name apart (#904). When
     * Codex does not list one, or the prompt is a steer, all of them go as text, with the files
     * Codex gave: it does not tell the model of a skill that only a user may start.
     */
    const inputFor = ({ text, skills }: PromptInput, isSteer: () => boolean) =>
      skills === undefined
        ? Effect.succeed({ ...textInput(text), native: false })
        : server.request("skills/list", { cwds: [spec.cwd] }).pipe(
            Effect.timeout(SKILLS_TIMEOUT),
            Effect.map(enabledSkills),
            Effect.orElseSucceed((): ReadonlyArray<ListedSkill> => []),
            Effect.map((listed) => {
              const chosen = skills.selected.flatMap((skill) => chosenSkill(listed, skill) ?? []);
              // Codex accepts a skill in `turn/steer` and never loads it (#900).
              if (isSteer() || chosen.length < skills.selected.length) {
                const files = new Map(chosen.map(({ name, path }) => [name, path]));
                return { ...textInput(skills.write({ files })), native: false };
              }
              const written = textInput(skills.write({ name: (name) => `$${name}`, note: "none" }));
              return {
                text: written.text,
                items: [
                  ...written.items,
                  ...chosen.map(({ name, path }) => ({ type: "skill", name, path })),
                ],
                native: true,
              };
            }),
          );

    /**
     * `turn/start` when idle, `thread/queue/add` while a turn runs or starts. The send is recorded
     * just before either request (#412), and the turn read once it has.
     */
    const deliverInput = Effect.fn("CodexDriver.deliverInput")(function* (
      input: CodexInput,
      inputRef: string,
      handOver: PromptInput["handOver"],
    ) {
      yield* handOver(input.text);
      if (activeTurnId === undefined && !startingTurn) {
        startingTurn = true;
        yield* server
          .request("turn/start", {
            threadId: codexThread,
            input: input.items,
            clientUserMessageId: inputRef,
            turnTrigger: "regent",
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { effort }),
          })
          .pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                startingTurn = false;
              }),
            ),
          );
        return { disposition: "started" as const, ref: inputRef };
      }
      const queued = yield* server.request("thread/queue/add", {
        threadId: codexThread,
        input: input.items,
        clientUserMessageId: inputRef,
      });
      const id = stringField(field(queued, "queuedSubmission"), "id");
      if (id !== undefined) regentQueued.set(id, inputRef);
      return { disposition: "queued" as const, ref: inputRef };
    });

    /** How many entries a list method's first page holds: background terminals, queued input. */
    const listed = (method: string) =>
      server.request(method, { threadId: codexThread }).pipe(
        Effect.map((page) => {
          const data = field(page, "data");
          return Array.isArray(data) ? data.length : 0;
        }),
      );

    /** Stops what an interrupted turn left running. Fails when a terminal survives. */
    const stopBackgroundTerminals = Effect.gen(function* () {
      yield* server.request("thread/backgroundTerminals/clean", { threadId: codexThread });
      const left = yield* listed("thread/backgroundTerminals/list");
      if (left > 0) {
        return yield* new DriverError({
          operation: "interrupt",
          detail: `${left} background terminal(s) still run after thread/backgroundTerminals/clean`,
        });
      }
    });

    /** `turn/steer` into the running turn, whose send is recorded already. */
    const steerInto = (turnId: string, input: CodexInput, steerRef: string) =>
      server
        .request("turn/steer", {
          threadId: codexThread,
          expectedTurnId: turnId,
          input: input.items,
          clientUserMessageId: steerRef,
        })
        .pipe(
          Effect.andThen(() => {
            const steer = pendingSteers.get(steerRef);
            if (steer === undefined) return Effect.void;
            steer.answered = true;
            if (activeTurnId === turnId) return Effect.void;
            // Accepted, but its turn ended unread before the answer came.
            pendingSteers.delete(steerRef);
            return emit({ type: "input-dropped", ref: steerRef });
          }),
          Effect.as({ disposition: "queued" as const, ref: steerRef }),
          Effect.catch((error) => {
            pendingSteers.delete(steerRef);
            // The turn ended first: the steer goes as the next prompt, its send recorded.
            return isNoActiveTurn(error)
              ? deliverInput(input, steerRef, () => Effect.void)
              : Effect.fail(error);
          }),
        );

    // Ends the event stream when the process exits.
    yield* server.exited.pipe(Effect.ensuring(Queue.end(out)), Effect.forkScoped);

    const exited: Effect.Effect<ProcessExit> = server.exited.pipe(
      Effect.map((code) => ({
        code,
        detail: `the Codex app-server exited with code ${code ?? "unknown"}`,
      })),
    );

    return {
      pid: server.pid,
      processStart: started,
      sessionRef: codexThread,
      attachEndpoint: `unix://${server.socketPath}`,
      prompt: (given) =>
        inputFor(given, () => false).pipe(
          Effect.flatMap((input) =>
            deliverInput(input, codexPromptId(given.deliveryId), given.handOver),
          ),
          Effect.mapError(toInputError("deliver a prompt")),
        ),
      steer: Effect.fn("CodexDriver.steer")(
        function* (
          given: PromptInput,
        ): Effect.fn.Return<
          { readonly disposition: "started" | "queued"; readonly ref: string },
          CodexError.CodexAppServerError | DriverError
        > {
          const steerRef = codexPromptId(given.deliveryId);
          const input = yield* inputFor(given, () => activeTurnId !== undefined);
          // Recorded once, before `turn/steer` or the prompt it goes as without a turn.
          yield* given.handOver(input.text);
          // Skills in Codex's own form cannot steer a turn that started since: they wait for it.
          if (activeTurnId === undefined || input.native) {
            return yield* deliverInput(input, steerRef, () => Effect.void);
          }
          const turnId = activeTurnId;
          // Registered first: Codex can echo the steer before it answers the request.
          pendingSteers.set(steerRef, { turnId, answered: false });
          return yield* steerInto(turnId, input, steerRef);
        },
        Effect.mapError(toInputError("steer")),
      ),
      interrupt: Effect.gen(function* () {
        interruptRequested = true;
        for (const [id, queuedRef] of regentQueued) {
          regentQueued.delete(id);
          yield* server
            .request("thread/queue/delete", { threadId: codexThread, queuedSubmissionId: id })
            .pipe(Effect.ignore);
          yield* emit({ type: "input-dropped", ref: queuedRef });
        }
        if (activeTurnId === undefined && startingTurn) {
          yield* Deferred.await(turnStarted).pipe(Effect.timeoutOption(TURN_START_WAIT));
        }
        const turnId = activeTurnId;
        if (turnId === undefined) {
          interruptRequested = false;
        } else {
          yield* server
            .request("turn/interrupt", { threadId: codexThread, turnId })
            .pipe(Effect.catchIf(isNoActiveTurn, () => Effect.void));
        }
        yield* stopBackgroundTerminals;
      }).pipe(
        Effect.mapError((error) =>
          Predicate.isTagged(error, "DriverError") ? error : toDriverError("interrupt")(error),
        ),
      ),
      events: Stream.fromQueue(out).pipe(Stream.mapEffect((event) => event)),
      exited,
      stop: server.terminate.pipe(Effect.andThen(exited)),
      answerApproval: (requestId, answer) =>
        Effect.suspend(() => {
          const pending = approvals.get(requestId);
          return pending === undefined ? Effect.succeed(false) : Deferred.succeed(pending, answer);
        }),
      setTuiAttached: (attached) =>
        Effect.suspend(() => {
          tuiAttached = attached;
          if (attached) return Effect.void;
          // The TUI left: what it never answered goes to the user through regent, as headless.
          const unannounced = [...waiting.values()].filter((entry) => !entry.announced);
          return Effect.forEach(unannounced, (entry) => entry.goHeadless, { discard: true });
        }),
      // Only a new effort, on the next `turn/start`: a cleared one needs a resume that names none.
      applySettings: (settings) =>
        Effect.suspend(() => {
          const problem = notLive(settings, ["effort"]);
          if (problem !== undefined) return Effect.fail(problem);
          if (typeof settings.effort === "string") effort = settings.effort;
          return Effect.void;
        }),
      // Background terminals, and input in Codex's queue, whoever queued it.
      pendingWork: Effect.gen(function* () {
        if (regentQueued.size > 0) return true;
        if ((yield* listed("thread/queue/list")) > 0) return true;
        return (yield* listed("thread/backgroundTerminals/list")) > 0;
      }).pipe(Effect.orElseSucceed(() => false)),
    } satisfies HeadlessProcess;
  }),
});
