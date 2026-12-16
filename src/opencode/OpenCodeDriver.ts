/**
 * The OpenCode driver (ADR-0022): one `opencode serve` per Thread (`./server.ts`), driven over
 * OpenCode 2's HTTP API. The Turn ledger comes from the server's own events, and Messages go in
 * as prompts through OpenCode's session inbox, `queue` or `steer`.
 *
 * Follows t3code's OpenCode v2 adapter (`packages/provider-opencode/src/server/v2/adapter.ts`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md, and its recorded event shapes
 * (`apps/server/src/orchestration-v2/testkit/fixtures/opencode2_*`):
 * - A session is created with its location, model, and permission rules, and regent's
 *   instructions, with the role's (#844), go in a session instructions entry (`session.instructions.entry.put`), which
 *   OpenCode keeps in the system prompt across compaction.
 * - A turn is an execution: `session.execution.started` to `session.execution.succeeded`,
 *   `failed`, or `interrupted`. The final text is the last `session.text.ended`, the complete
 *   value for any live fragments at the same message and text ordinal (`:2958-2974`).
 * - A prompt goes through the inbox: `session.inbox.enqueued`, then `session.inbox.delivered`
 *   once the model reads it, or `session.inbox.cancelled` (`opencode2_inbox`).
 * - Approvals are `permission.asked`, answered `once`, `always`, or `reject` with a message,
 *   because a rejection without one stops the whole execution (`DECLINED`, `:548-552`).
 *   `permission.replied` settles one answered elsewhere.
 * - Questions are forms (`form.created`); headless, the driver cancels them with a message the
 *   model reads, as t3code dismisses one (`DISMISSED`).
 * - A subagent runs in a child session (`opencode2_subagent`): its approvals and questions are the
 *   Thread's, so the driver follows every session whose parent it follows.
 * Deviations:
 * - One server per Thread, not one for every thread, so a TUI can join it (ADR-0022), and the
 *   Thread's MCP server and shell variables can name the Thread through the server's env.
 * - regent names the session itself (`newSessionId`, in OpenCode's own id format), so the MCP
 *   server's env can name it before the session exists.
 * - Each regent prompt carries `metadata.regent` with its ref (`openCodePromptRef`), which a
 *   restarted daemon reads back from the session's messages and inbox (ADR-0017). A prompt to an
 *   idle session goes `steer`, which runs at once; one to a running session goes `queue`.
 * - An execution leaves input it never read in the inbox (seen live on 2.4.6), so at each
 *   execution's end the driver cancels regent's, and reports `input-dropped` for each the
 *   session's messages show unread; the daemon's inbox sends it again. OpenCode answers a cancel
 *   of an item it already took with success too, so the cancel's answer proves nothing.
 * - A turn that starts with no regent input waiting is the user's when user input from another
 *   client (an attached TUI) is waiting (`byHuman`), and OpenCode's own otherwise.
 * - regent's context goes back after compaction with the next prompt (`context-compacted`), as
 *   Codex's does, though OpenCode keeps the instructions entry.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Random characters for a new session id.
import * as NodeCrypto from "node:crypto";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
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
  type LiveSettings,
  type ProcessExit,
  type PromptInput,
  SessionLost,
  type StartSpec,
  type TurnOutcome,
} from "../headless/Driver.ts";
import { processStart } from "../headless/processIdentity.ts";
import { COMPILE_CACHE_VARIABLES } from "../compileCache.ts";
import { entryFile } from "../regentFiles.ts";
import { openCodeErrorDetail, openCodeFailure } from "./failure.ts";
import { buildServeArgs, serverConfig } from "./launch.ts";
import {
  formatOpenCodeModel,
  OPENCODE_SUBAGENT_TOOL,
  type OpenCodeModel,
  openCodePermissions,
  parseOpenCodeModel,
} from "./policy.ts";
import {
  endpointUrl,
  type OpenCodeError,
  type OpenCodeEvent,
  type OpenCodeServer,
  type OpenCodeServerOptions,
  startOpenCodeServer,
  withRequestTimeout,
} from "./server.ts";

/** regent's OpenCode adapter, a stdio MCP server, run by the daemon's own Node. */
const OPENCODE_ADAPTER_SERVER = entryFile("opencodeAdapter");

/** The shell variable naming the Thread's session, which the driver sets per session. */
export const OPENCODE_SESSION_VARIABLE = "REGENT_OPENCODE_SESSION";

/** The key of regent's instructions entry, and of the metadata that marks regent's prompts. */
export const REGENT_KEY = "regent";

/** The `metadata.regent` regent gives the prompt or steer that carries this delivery. */
export const openCodePromptRef = (deliveryId: string): string => `regent:${deliveryId}`;

/** How long an interrupt waits for a turn regent just started to report its start. */
const TURN_START_WAIT = Duration.seconds(10);
/** How long a prompt waits to learn whether its skills are there, before it goes as text. */
const SKILLS_TIMEOUT = Duration.seconds(10);
/** A new server listed its skills within 300 ms (2.5.1), so one it lists after that is not there. */
const SKILL_READS = 20;
const BETWEEN_SKILL_READS = Duration.millis(100);

/** The text OpenCode is given, and the ids of the skills it loads before it. */
interface OpenCodeInput {
  readonly text: string;
  readonly skills: ReadonlyArray<string>;
}
const TOOL_SUMMARY_MAX_CHARS = 200;
/** How many of the newest user messages show whether the model read an input regent cancelled. */
const RECENT_MESSAGES = 50;
/** What a model reads when regent declines an approval with no reason of the user's. */
const DECLINED = "The user declined this request.";
/** What a root Thread's model reads when the driver cancels its question. */
const DISMISSED = "Nobody is at this terminal to answer, so regent dismissed the question.";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let idCounter = 0;

/**
 * A new session id in OpenCode's own format: `ses_`, 12 hex digits of the time, descending so
 * newer sorts first, then 14 random base-62 characters.
 */
export const newSessionId = (now: number): string => {
  idCounter = (idCounter + 1) % 0x1000;
  const descending = (~(BigInt(now) * 0x1000n + BigInt(idCounter)) & 0xffffffffffffn)
    .toString(16)
    .padStart(12, "0");
  let random = "";
  for (let index = 0; index < 14; index++) random += BASE62[NodeCrypto.randomInt(BASE62.length)];
  return `ses_${descending}${random}`;
};

export const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
export const stringField = (value: unknown, key: string): string | undefined => {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
};

/** The `ref` a regent prompt's `metadata` carries, or undefined for anyone else's. */
export const regentRef = (item: unknown): string | undefined =>
  stringField(field(field(item, "payload"), "metadata") ?? field(item, "metadata"), REGENT_KEY);

const asModel = (value: unknown): OpenCodeModel | undefined => {
  const providerID = stringField(value, "providerID");
  const id = stringField(value, "id");
  if (providerID === undefined || id === undefined) return undefined;
  const variant = stringField(value, "variant");
  return { providerID, id, ...(variant === undefined ? {} : { variant }) };
};

/** A model with the Thread's effort as its variant (#808), or with none when it has no effort. */
const withVariant = (model: OpenCodeModel, effort: string | undefined): OpenCodeModel => ({
  providerID: model.providerID,
  id: model.id,
  ...(effort === undefined ? {} : { variant: effort }),
});

/** A refusal OpenCode answered with holds nothing of the input; no answer leaves it unknown. */
const toInputError =
  (operation: string) =>
  (error: OpenCodeError | DriverError): DriverError | InputRefused =>
    error._tag === "OpenCodeError" && error.status !== undefined
      ? new InputRefused({ operation, detail: error.message })
      : toDriverError(operation)(error);

const toDriverError =
  (operation: string) =>
  (error: OpenCodeError | DriverError): DriverError =>
    error._tag === "DriverError" ? error : new DriverError({ operation, detail: error.message });

/** Starts the server a process runs on: the real one, or a test's scripted one. */
export type OpenCodeServerFactory = (
  options: OpenCodeServerOptions,
) => Effect.Effect<OpenCodeServer, OpenCodeError, Scope.Scope>;

export interface OpenCodeDriverOptions {
  /** The `opencode` CLI. Defaults to `opencode` on PATH. */
  readonly command?: string;
  /** Starts the server. Defaults to an `opencode serve` process (`./server.ts`). */
  readonly server?: OpenCodeServerFactory;
  /** The adapter's MCP server command line. Defaults to the repo's, on the daemon's Node. */
  readonly adapter?: { readonly command: string; readonly args: ReadonlyArray<string> };
}

/** The adapter's env: how it reaches the daemon, and the session it speaks for. */
const adapterEnv = (spec: StartSpec, sessionId: string): Record<string, string> => {
  const env: Record<string, string> = {
    REGENT_HEADLESS: "1",
    [OPENCODE_SESSION_VARIABLE]: sessionId,
  };
  // The compile cache's variables too, so the adapter's cache follows the CLI's (#931).
  for (const key of [
    "REGENT_THREAD",
    "REGENT_TOKEN",
    "REGENT_SOCKET",
    ...COMPILE_CACHE_VARIABLES,
  ]) {
    const value = spec.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};

/** A tool's name and a short summary of its input, for peek. */
const toolSummary = (input: unknown): string => {
  for (const key of ["command", "path", "filePath", "pattern", "url", "description"]) {
    const value = stringField(input, key);
    if (value !== undefined) return value.slice(0, TOOL_SUMMARY_MAX_CHARS);
  }
  return "";
};

export const makeOpenCodeDriver = (options: OpenCodeDriverOptions = {}): HeadlessDriver => ({
  start: Effect.fn("OpenCodeDriver.start")(function* (spec) {
    const parsed = parseOpenCodeModel(spec.model);
    if (parsed !== undefined && "invalid" in parsed) {
      return yield* new DriverError({ operation: "start", detail: parsed.invalid });
    }
    const sessionId = spec.sessionRef ?? newSessionId(yield* Clock.currentTimeMillis);
    const adapter = options.adapter ?? {
      command: process.execPath,
      args: [OPENCODE_ADAPTER_SERVER],
    };
    const roleConfig = spec.env["OPENCODE_CONFIG_CONTENT"];
    const config = serverConfig(roleConfig, { ...adapter, env: adapterEnv(spec, sessionId) });
    if (typeof config !== "string") {
      return yield* new DriverError({ operation: "start", detail: config.invalid });
    }

    const out = yield* Queue.unbounded<DriverEvent, Cause.Done>();
    const emit = (event: DriverEvent) => Queue.offer(out, event).pipe(Effect.asVoid);

    const server = withRequestTimeout(
      yield* (options.server ?? startOpenCodeServer)({
        command: options.command ?? "opencode",
        args: buildServeArgs(spec.launchArgs),
        cwd: spec.cwd,
        env: spec.env,
        config,
      }).pipe(Effect.mapError(toDriverError("start"))),
    );
    const sessionPath = `/api/session/${sessionId}`;

    /** The Thread's session and every subagent session under it. */
    const family = new Set([sessionId]);
    /** An execution runs in the Thread's session. */
    let running = false;
    /** regent sent a prompt to an idle session, and its execution has not started yet. */
    let startingTurn = false;
    let turnStarted = yield* Deferred.make<void>();
    /** regent's input in the inbox, unread: inbox id to ref. */
    const regentWaiting = new Map<string, string>();
    /** User input from another client (an attached TUI) in the inbox, unread. */
    const othersWaiting = new Set<string>();
    /** Steers sent into the running turn, not read yet, by ref. */
    const pendingSteers = new Set<string>();
    /** Refs already reported dropped, so OpenCode's own cancel event does not repeat them. */
    const dropped = new Set<string>();
    let turnRefs: Array<string> = [];
    let finalText: string | undefined;
    let finalItemId: string | undefined;
    let interruptRequested = false;
    let reportedModel: string | undefined;
    /** The model the session runs, without its variant: the one regent set, else the one it reports. */
    let baseModel: OpenCodeModel | undefined;
    /** The Thread's effort (#808): the variant regent sets on the session's model. */
    let effort = spec.effort;
    /** Tool names by call id, from `session.tool.input.started`, for peek. */
    const toolNames = new Map<string, string>();
    /** A TUI shares the process: its approvals and questions are the user's to answer there. */
    let tuiAttached = false;
    /** Requests waiting for a person, by id: approvals and questions. */
    const waiting = new Map<
      string,
      {
        readonly sessionID: string;
        announced: boolean;
        readonly goHeadless: Effect.Effect<void>;
        /** What the user is told when it ends unanswered by regent (withdrawn). */
        readonly onWithdrawn: Effect.Effect<void>;
      }
    >();

    const reportModel = Effect.fn("OpenCodeDriver.reportModel")(function* (value: unknown) {
      const ran = asModel(value);
      if (ran === undefined) return;
      baseModel = { providerID: ran.providerID, id: ran.id };
      const name = formatOpenCodeModel(ran);
      if (name === reportedModel) return;
      reportedModel = name;
      yield* emit({ type: "model-reported", model: name });
    });

    /** Takes a request off the waiting list; reports it withdrawn if the user was told of it. */
    const settle = (id: string) =>
      Effect.suspend(() => {
        const entry = waiting.get(id);
        if (entry === undefined) return Effect.void;
        waiting.delete(id);
        return entry.announced ? entry.onWithdrawn : Effect.void;
      });

    /** Registers a request; headless, it is handled at once, and attached, when the TUI leaves. */
    const awaitPerson = (
      id: string,
      sessionID: string,
      goHeadless: Effect.Effect<void>,
      onWithdrawn: Effect.Effect<void>,
    ) =>
      Effect.suspend(() => {
        const entry = {
          sessionID,
          announced: false,
          goHeadless: Effect.suspend(() => {
            entry.announced = true;
            return goHeadless;
          }),
          onWithdrawn,
        };
        waiting.set(id, entry);
        return tuiAttached ? Effect.void : entry.goHeadless;
      });

    /** Cancels a question the user cannot answer here, with what the model is told. */
    const cancelForm = (sessionID: string, formId: string, message: string) =>
      server
        .request(
          "DELETE",
          `/api/session/${sessionID}/form/${formId}?message=${encodeURIComponent(message)}`,
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not cancel an OpenCode question", {
              threadId: spec.threadId,
              cause: error.message,
            }),
          ),
        );

    const onForm = Effect.fn("OpenCodeDriver.onForm")(function* (form: unknown) {
      const formId = stringField(form, "id");
      const sessionID = stringField(form, "sessionID");
      if (formId === undefined || sessionID === undefined || !family.has(sessionID)) return;
      const fields = field(form, "fields");
      const asked = Array.isArray(fields)
        ? fields.flatMap(
            (entry) => stringField(entry, "description") ?? stringField(entry, "title") ?? [],
          )
        : [];
      // Attached, the user answers it in the TUI. Headless, a child asks its parent instead, with
      // regent_ask (#51), and the cancel's message says so.
      yield* awaitPerson(
        formId,
        sessionID,
        spec.hasParent === true
          ? cancelForm(sessionID, formId, ASK_REDIRECT)
          : Effect.gen(function* () {
              yield* Effect.logWarning("Cancelled a question in a headless OpenCode Thread", {
                threadId: spec.threadId,
              });
              yield* emit({
                type: "dialog-cancelled",
                method: "question",
                title: asked[0] ?? stringField(form, "title") ?? "OpenCode asked for input",
                ...(asked.length === 0 ? {} : { detail: asked.join("\n") }),
              });
              yield* cancelForm(sessionID, formId, DISMISSED);
            }),
        Effect.void,
      );
    });

    const onPermission = Effect.fn("OpenCodeDriver.onPermission")(function* (data: unknown) {
      const requestId = stringField(data, "id");
      const sessionID = stringField(data, "sessionID");
      if (requestId === undefined || sessionID === undefined || !family.has(sessionID)) return;
      const action = stringField(data, "action") ?? "tool";
      const rawResources = field(data, "resources");
      const resources = Array.isArray(rawResources)
        ? rawResources.filter((entry): entry is string => typeof entry === "string")
        : [];
      const request: ApprovalRequest = {
        requestId,
        tool: action,
        input: { resources },
        suggestions: [],
        title:
          resources.length === 0
            ? `OpenCode asks to use ${action}`
            : `OpenCode asks to use ${action}: ${resources.join(", ")}`,
      };
      yield* awaitPerson(
        requestId,
        sessionID,
        emit({ type: "approval-requested", request }),
        emit({ type: "approval-withdrawn", requestId }),
      );
    });

    /**
     * Cancels regent's input still in the inbox, and reports each dropped. OpenCode answers a
     * cancel of an item it already took with success too (2.4.6), so an input counts as dropped
     * only once the session's user messages show the model never read it.
     */
    const dropWaiting = Effect.fn("OpenCodeDriver.dropWaiting")(function* () {
      if (regentWaiting.size === 0) return;
      const cancels = [...regentWaiting];
      for (const [inboxId] of cancels) {
        yield* server.request("DELETE", `${sessionPath}/inbox/${inboxId}`).pipe(Effect.ignore);
      }
      const read = yield* server
        .request("GET", `${sessionPath}/message?type=user&limit=${RECENT_MESSAGES}`)
        .pipe(
          Effect.map((page) => {
            const messages = field(page, "data");
            return new Set(
              Array.isArray(messages)
                ? messages.flatMap((message) => regentRef(message) ?? [])
                : [],
            );
          }),
          Effect.option,
        );
      // Unreadable: leave each to OpenCode's own events.
      if (read._tag === "None") return;
      for (const [inboxId, ref] of cancels) {
        // Read: its delivery reports it. Gone already: OpenCode's own event reported it.
        if (read.value.has(ref) || !regentWaiting.has(inboxId)) continue;
        regentWaiting.delete(inboxId);
        pendingSteers.delete(ref);
        dropped.add(ref);
        yield* emit({ type: "input-dropped", ref });
      }
    });

    const onExecutionEnd = Effect.fn("OpenCodeDriver.onExecutionEnd")(function* (
      type: string,
      data: unknown,
    ) {
      if (!running) return;
      running = false;
      startingTurn = false;
      const outcome: TurnOutcome =
        type === "session.execution.interrupted" || interruptRequested
          ? "interrupted"
          : type === "session.execution.failed"
            ? "failed"
            : "completed";
      // Interrupted without regent asking, while a TUI is on the process: the user's stop there.
      const byHuman = outcome === "interrupted" && !interruptRequested && tuiAttached;
      interruptRequested = false;
      turnStarted = yield* Deferred.make<void>();
      // Input the execution never read stays in the inbox (2.4.6): after a failed or interrupted
      // one it waits for the next prompt, and after a completed one OpenCode may run it later as
      // a turn of its own. Either way it goes back to regent's inbox, which sends it again.
      yield* dropWaiting();
      // Approvals and questions the execution left open can no longer be answered.
      for (const id of waiting.keys()) yield* settle(id);
      const error = field(data, "error");
      const detail = outcome === "failed" ? openCodeErrorDetail(error) : undefined;
      yield* emit({
        type: "turn-ended",
        outcome,
        finalText,
        ...(finalItemId ? { finalItemId } : {}),
        promptRefs: turnRefs,
        ...(detail === undefined ? {} : { detail }),
        ...(outcome === "failed"
          ? { failure: openCodeFailure(error, yield* Clock.currentTimeMillis) }
          : {}),
        ...(byHuman ? { byHuman } : {}),
      });
    });

    const onEvent = Effect.fn("OpenCodeDriver.onEvent")(function* (event: OpenCodeEvent) {
      const data = event.data;
      const eventSession = stringField(data, "sessionID");
      switch (event.type) {
        case "session.created": {
          const parent = stringField(data, "parentID");
          if (eventSession !== undefined && parent !== undefined && family.has(parent)) {
            family.add(eventSession);
          }
          return;
        }
        case "permission.asked":
          return yield* onPermission(data);
        case "permission.replied":
        case "form.replied":
        case "form.cancelled": {
          const id = stringField(data, "requestID") ?? stringField(data, "id");
          return id === undefined ? undefined : yield* settle(id);
        }
        case "form.created":
          return yield* onForm(field(data, "form"));
      }
      if (eventSession === undefined) return;
      if (event.type.startsWith("session.tool.") && family.has(eventSession)) {
        const callId = stringField(data, "id") ?? "";
        switch (event.type) {
          case "session.tool.input.started":
            toolNames.set(callId, stringField(data, "name") ?? "tool");
            return;
          case "session.tool.called":
            return yield* emit({
              type: "activity",
              activity: {
                kind: "tool-started",
                ...(callId === "" ? {} : { toolId: callId }),
                tool: toolNames.get(callId) ?? "tool",
                summary: toolSummary(field(data, "input")),
              },
            });
          case "session.tool.success":
          case "session.tool.failed": {
            const tool = toolNames.get(callId) ?? "tool";
            toolNames.delete(callId);
            return yield* emit({
              type: "activity",
              activity: {
                kind: "tool-ended",
                tool,
                ...(callId === "" ? {} : { toolId: callId }),
                isError: event.type === "session.tool.failed",
              },
            });
          }
        }
        return;
      }
      if (eventSession !== sessionId) return;
      switch (event.type) {
        case "session.inbox.enqueued": {
          const inboxId = stringField(data, "inboxID");
          const item = field(data, "item");
          if (inboxId === undefined || stringField(item, "type") !== "user") return;
          const ref = regentRef(item);
          if (ref === undefined) othersWaiting.add(inboxId);
          else regentWaiting.set(inboxId, ref);
          return;
        }
        case "session.execution.started": {
          if (running) return;
          // A turn with regent input waiting is regent's; with only another client's, the user's.
          const byHuman = regentWaiting.size === 0 && !startingTurn && othersWaiting.size > 0;
          running = true;
          startingTurn = false;
          turnRefs = [];
          finalText = undefined;
          finalItemId = undefined;
          yield* Deferred.succeed(turnStarted, undefined);
          return yield* emit(
            byHuman ? { type: "turn-started", byHuman } : { type: "turn-started" },
          );
        }
        case "session.inbox.delivered": {
          const inboxId = stringField(data, "inboxID");
          if (inboxId === undefined) return;
          othersWaiting.delete(inboxId);
          const ref = regentWaiting.get(inboxId);
          if (ref === undefined) return;
          regentWaiting.delete(inboxId);
          turnRefs.push(ref);
          if (pendingSteers.delete(ref)) yield* emit({ type: "steer-read", ref });
          return;
        }
        case "session.inbox.cancelled": {
          const inboxId = stringField(data, "inboxID");
          if (inboxId === undefined) return;
          othersWaiting.delete(inboxId);
          const ref = regentWaiting.get(inboxId);
          if (ref === undefined) return;
          regentWaiting.delete(inboxId);
          pendingSteers.delete(ref);
          if (dropped.has(ref)) return;
          dropped.add(ref);
          return yield* emit({ type: "input-dropped", ref });
        }
        case "session.step.started":
          return yield* reportModel(field(data, "model"));
        case "session.model.selected":
          return yield* reportModel(field(data, "model"));
        case "session.text.delta":
        case "session.text.ended": {
          if (!running) return;
          const messageId = stringField(data, "assistantMessageID");
          const ordinal = field(data, "ordinal");
          const nativeId =
            messageId &&
            typeof ordinal === "number" &&
            Number.isSafeInteger(ordinal) &&
            ordinal >= 0
              ? `${messageId}:${ordinal}`
              : undefined;
          if (event.type === "session.text.delta") {
            const text = stringField(data, "delta");
            if (nativeId === undefined || !text) return;
            return yield* emit({ type: "text-delta", nativeId, text });
          }
          const text = stringField(data, "text");
          if (text === undefined || text.trim().length === 0) return;
          finalText = text;
          finalItemId = nativeId;
          return yield* emit({
            type: "activity",
            activity: { kind: "text", text, ...(nativeId === undefined ? {} : { nativeId }) },
          });
        }
        // regent's context goes back with the next prompt (the registry's `driver` method).
        case "session.compaction.ended":
          return yield* emit({ type: "context-compacted" });
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
          return yield* onExecutionEnd(event.type, data);
      }
    });

    // The server buffers its events, so the reader can start before the session opens.
    yield* server.events.pipe(
      Stream.runForEach((event) =>
        onEvent(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("The OpenCode driver could not handle an event", {
              threadId: spec.threadId,
              type: event.type,
              cause,
            }),
          ),
        ),
      ),
      Effect.ensuring(Queue.end(out)),
      Effect.forkScoped,
    );

    const failStart = (detail: string) =>
      server.terminate.pipe(
        Effect.andThen(Effect.fail(new DriverError({ operation: "start", detail }))),
      );

    // A session with no model runs the server's default, until a step names the one it ran.
    const serverDefault = server.request("GET", "/api/model/default").pipe(
      Effect.map((answer) => {
        const data = field(answer, "data");
        return asModel({ providerID: field(data, "providerID"), id: field(data, "modelID") });
      }),
      Effect.orElseSucceed((): OpenCodeModel | undefined => undefined),
    );
    /** The model regent sets: the Thread's, else (for an effort) the session's or the default. */
    const startModel = (current: OpenCodeModel | undefined) =>
      parsed !== undefined || effort === undefined
        ? Effect.succeed(parsed)
        : current === undefined
          ? serverDefault
          : Effect.succeed<OpenCodeModel | undefined>(current);
    let setModel: OpenCodeModel | undefined;

    const permissions = openCodePermissions(spec.permissionMode);
    const create = startModel(undefined).pipe(
      Effect.flatMap((model) => {
        setModel = model;
        return server.request("POST", "/api/session", {
          id: sessionId,
          location: { directory: spec.cwd },
          ...(spec.label === undefined ? {} : { title: `regent ${spec.label}` }),
          ...(model === undefined ? {} : { model: withVariant(model, effort) }),
          permissions,
        });
      }),
    );
    const opened: unknown =
      spec.sessionRef === undefined
        ? yield* create.pipe(Effect.mapError(toDriverError("create an OpenCode session")))
        : yield* server.request("GET", sessionPath).pipe(
            Effect.catchIf(
              (error) => error.status === 404,
              (): Effect.Effect<unknown, DriverError | SessionLost | OpenCodeError> =>
                spec.mustResume
                  ? Effect.fail(
                      new SessionLost({
                        sessionRef: sessionId,
                        detail: `OpenCode has no session ${sessionId}`,
                      }),
                    )
                  : create,
            ),
            Effect.tap((found) =>
              startModel(asModel(field(field(found, "data"), "model"))).pipe(
                Effect.flatMap((model) => {
                  setModel = model;
                  return Effect.all(
                    [
                      model === undefined
                        ? Effect.void
                        : server.request("POST", `${sessionPath}/model`, {
                            model: withVariant(model, effort),
                          }),
                      server.request("PATCH", sessionPath, { permissions }),
                    ],
                    { discard: true },
                  );
                }),
              ),
            ),
            Effect.mapError((error) =>
              error._tag === "OpenCodeError"
                ? toDriverError("resume the OpenCode session")(error)
                : error,
            ),
          );
    if (effort !== undefined && setModel === undefined) {
      return yield* failStart(
        `OpenCode reports no default model to run at effort ${effort}: give the Thread a model`,
      );
    }
    const sessionModel =
      setModel ?? asModel(field(field(opened, "data"), "model")) ?? (yield* serverDefault);
    if (sessionModel !== undefined) yield* reportModel(sessionModel);

    // regent's instructions and the role's (#844), kept with the session's system prompt. OpenCode
    // ignores a put of the value it holds, and shows the model a changed one as superseding the
    // last (`InstructionEntry.put`), so a role edit can reach the session live (#848).
    let instructions = sessionInstructions(OPENCODE_SUBAGENT_TOOL, spec);
    const putInstructions = (value: string) =>
      server
        .request(
          "PUT",
          `/api/experimental/session/${sessionId}/instructions/entries/${REGENT_KEY}`,
          {
            value,
          },
        )
        .pipe(
          Effect.mapError(toDriverError("set regent's instructions")),
          Effect.tap(() =>
            Effect.sync(() => {
              instructions = value;
            }),
          ),
        );
    yield* putInstructions(instructions);
    // The agent's shells name the session (the registry's `shellSession`), and a nested
    // `opencode` started there gets the role's config, not regent's MCP server and its token.
    yield* server
      .request("PUT", `${sessionPath}/environment`, {
        variables: {
          [OPENCODE_SESSION_VARIABLE]: sessionId,
          OPENCODE_CONFIG_CONTENT: roleConfig ?? "{}",
        },
      })
      .pipe(Effect.mapError(toDriverError("set the session's shell environment")));

    const started = processStart(server.pid);
    if (started === undefined) {
      return yield* failStart(
        `could not read the start time of the OpenCode server (pid ${server.pid})`,
      );
    }

    /** The ids of the skills OpenCode lists now; none when it does not answer. */
    const listedSkills = server
      .request(
        "GET",
        `/api/skill?${new URLSearchParams({ "location[directory]": spec.cwd }).toString()}`,
      )
      .pipe(
        Effect.map((listed) => {
          const data = field(listed, "data");
          return new Set(Array.isArray(data) ? data.map((item) => stringField(item, "id")) : []);
        }),
      );

    /**
     * A prompt's text and the skills to load beside it. OpenCode puts any number of skills before
     * the text, in any delivery mode, so the text says they are loaded: without that, the model
     * loads each again (#904). OpenCode refuses a prompt with a skill it does not have, so when it
     * lists one of them not, all go as text. A new server lists none until its plugins are ready.
     */
    const inputFor = Effect.fn("OpenCodeDriver.inputFor")(function* ({
      text,
      skills,
    }: PromptInput): Effect.fn.Return<OpenCodeInput> {
      if (skills === undefined) return { text, skills: [] };
      const ids = skills.selected.map(({ name }) => name);
      const listed = yield* listedSkills.pipe(
        Effect.map((known) => ids.every((id) => known.has(id))),
        Effect.repeat({
          until: (all) => all,
          schedule: Schedule.spaced(BETWEEN_SKILL_READS),
          times: SKILL_READS - 1,
        }),
        Effect.timeout(SKILLS_TIMEOUT),
        Effect.orElseSucceed(() => false),
      );
      return listed
        ? { text: skills.write({ note: "loaded" }), skills: ids }
        : { text, skills: [] };
    });

    /** Puts input in the session's inbox: `steer` when idle, so it runs at once; `queue` otherwise. */
    const deliverInput = Effect.fn("OpenCodeDriver.deliverInput")(function* (
      { text, skills }: OpenCodeInput,
      ref: string,
      delivery: "steer" | "queue",
    ) {
      const response = yield* server.request("POST", `${sessionPath}/prompt`, {
        text,
        delivery,
        ...(skills.length === 0 ? {} : { skills: skills.map((id) => ({ id })) }),
        metadata: { [REGENT_KEY]: ref },
      });
      const inboxId = stringField(field(response, "data"), "id");
      // The enqueued event may already have come, and the delivery too.
      if (inboxId !== undefined && !turnRefs.includes(ref) && !dropped.has(ref)) {
        regentWaiting.set(inboxId, ref);
      }
    });

    /** A prompt: starts a turn when idle, or waits in the inbox for the running one to end. */
    const prompt = Effect.fn("OpenCodeDriver.prompt")(function* (
      input: OpenCodeInput,
      ref: string,
      handOver: PromptInput["handOver"],
    ) {
      yield* handOver(input.text);
      if (!running && !startingTurn) {
        startingTurn = true;
        yield* deliverInput(input, ref, "steer").pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              startingTurn = false;
            }),
          ),
        );
        return { disposition: "started" as const, ref };
      }
      yield* deliverInput(input, ref, "queue");
      return { disposition: "queued" as const, ref };
    });

    const applySettings = Effect.fn("OpenCodeDriver.applySettings")(function* (
      settings: LiveSettings,
    ) {
      // The model and its variant go together: the Thread's effort is the model's variant.
      if (settings.model !== undefined || settings.effort !== undefined) {
        const next = settings.model === undefined ? baseModel : parseOpenCodeModel(settings.model);
        if (next !== undefined && "invalid" in next) {
          return yield* new DriverError({ operation: "set the model", detail: next.invalid });
        }
        const model = next ?? (yield* serverDefault);
        if (model === undefined) {
          return yield* new DriverError({
            operation: "set the effort",
            detail: "OpenCode reports no model to set the effort on",
          });
        }
        const nextEffort = settings.effort === undefined ? effort : (settings.effort ?? undefined);
        yield* server
          .request("POST", `${sessionPath}/model`, { model: withVariant(model, nextEffort) })
          .pipe(
            Effect.mapError(
              toDriverError(settings.model === undefined ? "set the effort" : "set the model"),
            ),
          );
        baseModel = model;
        effort = nextEffort;
      }
      if (settings.permissionMode !== undefined) {
        yield* server
          .request("PATCH", sessionPath, {
            permissions: openCodePermissions(settings.permissionMode),
          })
          .pipe(Effect.mapError(toDriverError("set the permission mode")));
      }
    });

    const exited: Effect.Effect<ProcessExit> = server.exited.pipe(
      Effect.map((code) => ({
        code,
        detail: `the OpenCode server exited with code ${code ?? "unknown"}`,
      })),
    );

    return {
      pid: server.pid,
      processStart: started,
      sessionRef: sessionId,
      attachEndpoint: endpointUrl(server.url, server.password),
      prompt: (given) =>
        inputFor(given).pipe(
          Effect.flatMap((input) =>
            prompt(input, openCodePromptRef(given.deliveryId), given.handOver),
          ),
          Effect.mapError(toInputError("deliver a prompt")),
        ),
      steer: (given: PromptInput) => {
        const ref = openCodePromptRef(given.deliveryId);
        return Effect.gen(function* () {
          const input = yield* inputFor(given);
          if (!running) return yield* prompt(input, ref, given.handOver);
          yield* given.handOver(input.text);
          // Registered first: OpenCode can deliver the steer before it answers the request.
          pendingSteers.add(ref);
          yield* deliverInput(input, ref, "steer").pipe(
            Effect.tapError(() => Effect.sync(() => pendingSteers.delete(ref))),
          );
          return { disposition: "queued" as const, ref };
        }).pipe(Effect.mapError(toInputError("steer")));
      },
      interrupt: Effect.gen(function* () {
        interruptRequested = true;
        yield* dropWaiting();
        if (!running && startingTurn) {
          yield* Deferred.await(turnStarted).pipe(Effect.timeoutOption(TURN_START_WAIT));
        }
        if (!running) {
          interruptRequested = false;
          return;
        }
        yield* server.request("POST", `${sessionPath}/interrupt?resume=false`);
      }).pipe(Effect.mapError(toDriverError("interrupt"))),
      events: Stream.fromQueue(out),
      exited,
      stop: server.terminate.pipe(Effect.andThen(exited)),
      answerApproval: (requestId: string, answer: ApprovalAnswer) =>
        Effect.suspend(() => {
          const entry = waiting.get(requestId);
          if (entry === undefined || !entry.announced) return Effect.succeed(false);
          const body =
            answer.decision === "deny"
              ? { decision: "reject", message: answer.reason ?? DECLINED }
              : { decision: answer.scope === "session" ? "always" : "once" };
          return server
            .request("POST", `/api/session/${entry.sessionID}/permission/${requestId}/reply`, body)
            .pipe(
              // Forgotten once OpenCode has it: a failed answer can be given again.
              Effect.tap(() => Effect.sync(() => waiting.delete(requestId))),
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning("OpenCode refused an approval's answer", {
                  threadId: spec.threadId,
                  cause: error.message,
                }).pipe(Effect.as(false)),
              ),
            );
        }),
      applySettings,
      setRoleInstructions: (block) =>
        Effect.suspend(() => {
          const next = sessionInstructions(OPENCODE_SUBAGENT_TOOL, {
            ...(block === undefined ? {} : { roleInstructions: block }),
            ...(spec.seed === undefined ? {} : { seed: spec.seed }),
          });
          return next === instructions ? Effect.void : putInstructions(next);
        }),
      setTuiAttached: (attached) =>
        Effect.suspend(() => {
          tuiAttached = attached;
          if (attached) return Effect.void;
          // The TUI left: what it never answered goes to the user through regent, as headless.
          const unannounced = [...waiting.values()].filter((entry) => !entry.announced);
          return Effect.forEach(unannounced, (entry) => entry.goHeadless, { discard: true });
        }),
      // Input waiting in the session's inbox, whoever sent it, and shells still running.
      pendingWork: Effect.gen(function* () {
        if (regentWaiting.size > 0) return true;
        const inbox = yield* server.request("GET", `${sessionPath}/inbox`);
        const queued = field(inbox, "data");
        if (Array.isArray(queued) && queued.length > 0) return true;
        const jobs = yield* server.request(
          "GET",
          `/api/experimental/job?sessionID=${sessionId}&kind=shell&descendants=true`,
        );
        const list = field(jobs, "data");
        return Array.isArray(list) && list.some((job) => stringField(job, "status") === "running");
      }).pipe(Effect.orElseSucceed(() => false)),
    } satisfies HeadlessProcess;
  }),
});
