/**
 * The Claude driver: runs a Thread's Claude session headless through the Agent SDK's `query()`
 * with streaming input, and turns its messages into driver events.
 *
 * Its turn events keep the process warm and cross-check the Turn ledger, which comes from the
 * adapter plugin's hooks (`turnLedger: "hooks"` on the registry entry, ADR-0007). The plugin is
 * loaded into every session it starts, so the ledger works whether or not the user installed it.
 *
 * Follows t3code's Claude adapter (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md:
 * - The prompt is a queue-backed async iterable (`:1753-1760`), and the `Query` object itself is
 *   iterated, not its raw generator, whose `return()` deadlocks interruption (`:1236-1240`).
 * - The CLI runs in its own process group, killed whole on exit, beside a watcher that
 *   stops it with the daemon (`spawnClaudeProcessGroup`, `:421-490`): `../headless/watchedProcess.ts`.
 * - New versus resume (`:14379-14384`): a session id with a transcript is resumed; a fresh one
 *   is passed as `sessionId`. Reusing `sessionId` on a session with turns fails "already in use".
 * - Lost sessions (#14): a session with turns whose transcript is missing or holds no
 *   conversation (`claudeTranscriptState`, `:15529-15564`) cannot be resumed, and neither can one
 *   Claude answers "No conversation found with session ID:" for, as a result error or on stderr
 *   (`:418-419,2007-2035`). Either is a `SessionLost`, which the daemon recovers from.
 * - The `resume_return` dialog ("compact or keep history" on resuming an old session,
 *   `:13972-14030,14435`) is not declared in `supportedDialogKinds`, so Claude never raises it
 *   headless and resumes with the full history. One that arrives anyway is a failed resume
 *   (amendment 14 of #1): it is cancelled and the process ends. t3code declares it and asks the
 *   user instead.
 * - The result classifier (`terminalStatusFromResult`, `:5228-5259`): `aborted_*` terminal
 *   reasons are interruptions, and a `success` result carrying `is_error`, a 429, or a 529 is a
 *   failure (amendment 7). The extra mid-turn result a steer produces is ignored
 *   (`:13122-13145`): an `aborted_*` result regent did not ask for can only come from one.
 * - A failed turn's class comes from its last assistant `error`, else the result's
 *   `api_error_status`, and a usage limit's reset time from its last rejected `rate_limit_event`
 *   (#424). Claude never continues a headless session at the reset (#419): regent's
 *   continuation is the only one.
 * - After `interrupt()`, the stream's exception is a normal cut-off (`finalizeActiveTurnAfterQueryExit`,
 *   `:10832-10887`): the turn is `interrupted`, never `failed`.
 * - A steer is a user message with `priority: "next"` (`:15312-15472`); `"now"`
 *   would cancel the tool calls in flight. It is read once Claude starts it (`command_lifecycle`
 *   `started`) or echoes its uuid, and dropped if Claude cancels, discards, or refuses it
 *   (`markSteersAccepted`, `:10279-10328`).
 * - Match partial text to its complete snapshot by API message and text block ordinal
 *   (`:11947-12094`). Regent omits thinking, tool arguments and child streams.
 * - Interrupt is `query.interrupt()` (`:15161-15247`); the Supervisor times it out.
 * - Pending background work keeps the process warm (`hasPendingBackgroundWork`,
 *   `:15576-15609`): the `background_tasks_changed` level and a pending `ScheduleWakeup`
 *   (`:6864-6930`). Activity-free (`ambient`) tasks do not count.
 * Deviations:
 * - `settingSources` is passed explicitly (ADR-0003); t3code leaves it out (`:2613`).
 * - Artifacts (#207): t3code sets `CLAUDE_CODE_ENTRYPOINT=t3-code` (`ClaudeHome.ts:75-90`), which
 *   gives its headless turns the built-in `Artifact` tool. regent keeps the SDK's `sdk-ts` and
 *   sets `CLAUDE_CODE_ARTIFACT=1`: Claude Code 2.1.334 turns `Artifact` off for `sdk-*` unless it
 *   is truthy ("not `claude -p` or the SDK, unless CLAUDE_CODE_ARTIFACT=1 is set"). On 2.1.337
 *   the same check (`sdk_default_off`) gates the `claude-artifacts` MCP server that replaces
 *   `Artifact` for a login Claude Code has moved to it (#573): without the switch, a headless
 *   turn gets neither. A non-SDK entrypoint would change the `cc_entrypoint` billing attribution
 *   and leave Claude Code's known-entrypoint lists (the 400k auto-compact default among them). A
 *   role's env wins.
 * - `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` is not set (t3code sets it, `:1786-1800`): regent
 *   picks up a cut-off turn with its own continuation (#13), and two "continue" signals would
 *   make the agent repeat work.
 * - Approvals (#12) follow `canUseToolEffect` (`:13541-13808`): `canUseTool` is installed in
 *   every mode, the call waits on a Deferred raced against the SDK's abort signal, and the
 *   answer maps as `permissionResultFromDecision` does (`:5020-5083`), "allow for session"
 *   included. A withdrawn request (the signal aborted) is reported, so the daemon expires it.
 *   Deviations: AskUserQuestion and ExitPlanMode are denied at once and reported as dialogs, not
 *   held for answers, and every MCP elicitation is cancelled (t3code shows a card for some,
 *   `:13810-13970`): a headless Thread has no one to ask, so the user gets an attention item instead
 *   (amendment 9 of #1).
 * - `regent set` applies a new model or permission mode to the running query with `setModel`
 *   and `setPermissionMode`, as t3code does (`:2080-2113`), and a new effort with
 *   `applyFlagSettings({ effortLevel })`, as t3code does (`:2429-2437`). As in t3code, the launch
 *   passes the SDK's `effort`, and a cleared effort restarts Claude (`:2418-2427`), whose live
 *   clear would go to the model's default rather than the user's settings (#808).
 * - No `resumeSessionAt` trimming, MCP injection, or usage accounting: lost sessions arrive
 *   with #14.
 * - Stop interrupts a running turn, then ends the input so the CLI exits, and resolves on the
 *   child's exit (prior-art comment on #1, section 6). t3code closes the query and moves on.
 *   A stop cut short kills the CLI, so the daemon's stop budget bounds it (#435).
 * - Interrupt keeps the process (#1, "Interrupt keeps the process"); t3code always closes the
 *   query after `interrupt()` (`:15205`). A spike against Claude Code 2.x with the SDK at
 *   0.3.332 confirmed the query takes more input after `interrupt()` and runs it as a new turn.
 * - A steer still unread when its turn ends is late: Claude runs it as its next prompt, as
 *   t3code notes (`:10360-10364`). It is not reported here; the Supervisor settles it at the
 *   turn's end.
 * - A prompt's or steer's `uuid` is derived from its delivery id (`promptUuid.ts`), not fresh as
 *   t3code's is, so a restarted daemon can find it in the transcript (ADR-0017).
 */
// @effect-diagnostics nodeBuiltinImport:off -- The transcript and PATH checks are synchronous.
import * as NodeFS from "node:fs";
import {
  type CanUseTool,
  type ElicitationResult,
  type OnElicitation,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  query as sdkQuery,
  type Query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  type ApprovalAnswer,
  ASK_REDIRECT,
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  SessionLost,
  type HeadlessProcess,
  notLive,
  type PromptInput,
  type ProcessExit,
  type TurnOutcome,
} from "../headless/Driver.ts";
import { processStart } from "../headless/processIdentity.ts";
import type { TurnFailure } from "../headless/turnFailure.ts";
import { launchWatched, type WatchedProcess } from "../headless/watchedProcess.ts";
import { type SdkTurnErrors, sdkTurnFailure } from "./failure.ts";
import { ADAPTER_PLUGIN_DIR, findClaude, noClaude } from "./launch.ts";
import { sdkLaunchOptions } from "./launchArgs.ts";
import { claudePromptUuid } from "./promptUuid.ts";
import { claudeTranscriptPath } from "./transcript.ts";

const SPAWN_TIMEOUT = Duration.seconds(30);
const INTERRUPT_TIMEOUT = Duration.seconds(10);
/** Claude gives its commands as it starts, so this waits only for a slow start. */
const COMMANDS_TIMEOUT = Duration.seconds(10);
const EXIT_AFTER_INPUT_END = Duration.seconds(5);
const EXIT_AFTER_CLOSE = Duration.seconds(5);
/** After the CLI exits, how long its message stream may take to drain. */
const DRAIN_AFTER_EXIT = Duration.seconds(2);
const TOOL_SUMMARY_MAX_CHARS = 200;
const STDERR_TAIL_CHARS = 2_000;

/** Claude Code's answer to a `--resume` whose session is gone (t3code `ClaudeAdapterV2.ts:418-419`). */
const CONVERSATION_NOT_FOUND = "No conversation found with session ID:";

/** A transcript line that is part of the conversation, not metadata. */
const isConversationLine = (line: string): boolean => {
  try {
    const type = (JSON.parse(line) as { readonly type?: unknown }).type;
    return type === "user" || type === "assistant";
  } catch {
    return false;
  }
};

/**
 * Whether a session's transcript can be resumed: it holds a conversation, holds only metadata
 * (`empty`), or is `missing`. Follows t3code's `claudeTranscriptState`, which also scans other
 * projects' folders; regent's Threads keep their cwd, so only the cwd's is read.
 */
const claudeTranscriptState = (
  path: string,
): { readonly state: "conversation" | "empty" | "missing"; readonly modifiedAt?: number } => {
  let text: string;
  let modifiedAt: number;
  try {
    modifiedAt = NodeFS.statSync(path).mtimeMs;
    text = NodeFS.readFileSync(path, "utf8");
  } catch {
    return { state: "missing" };
  }
  return {
    state: text.split("\n").some(isConversationLine) ? "conversation" : "empty",
    modifiedAt,
  };
};

/**
 * Claude Code's names for permission modes, which the CLI takes as given. The SDK's type
 * still calls `manual` `default`.
 */
type SdkPermissionMode = NonNullable<Options["permissionMode"]>;
type SdkEffort = NonNullable<Options["effort"]>;

/**
 * The variable that sets Claude Code's effort. It beats every other source, a live
 * `applyFlagSettings` included: Claude Code 2.1.340 answers one with "apply_flag_settings:
 * CLAUDE_CODE_EFFORT_LEVEL overrides effort for this session" (#808).
 */
const EFFORT_VARIABLE = "CLAUDE_CODE_EFFORT_LEVEL";

type ResultReading =
  | { readonly kind: "ignore" }
  | {
      readonly kind: "turn-ended";
      readonly outcome: TurnOutcome;
      readonly finalText: string | undefined;
      readonly detail: string | undefined;
      readonly failure?: TurnFailure | undefined;
    };

/**
 * What a `result` means for the turn. `interruptRequested`: regent asked this turn to stop.
 * `turnErrors`: what the turn's messages said about its failure, which classes a failed turn.
 */
const readResult = (
  result: SDKResultMessage,
  interruptRequested: boolean,
  turnErrors: SdkTurnErrors,
): ResultReading => {
  const failed = (detail: string, apiErrorStatus?: number | null): ResultReading => ({
    kind: "turn-ended",
    outcome: "failed",
    finalText: undefined,
    detail,
    failure: sdkTurnFailure({ ...turnErrors, apiErrorStatus }),
  });
  const aborted =
    result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools";
  if (aborted && !interruptRequested) return { kind: "ignore" };
  if (aborted) {
    return { kind: "turn-ended", outcome: "interrupted", finalText: undefined, detail: undefined };
  }
  if (result.subtype === "success") {
    const status = result.api_error_status;
    if (result.is_error || status === 429 || status === 529) {
      return failed(
        status === 429
          ? "Claude API rate limit reached."
          : result.result.length > 0
            ? result.result
            : "Claude reported an error.",
        status,
      );
    }
    return {
      kind: "turn-ended",
      outcome: "completed",
      finalText: result.result.length > 0 ? result.result : undefined,
      detail: undefined,
    };
  }
  const errors = result.errors.join("\n");
  if (interruptRequested || errors.toLowerCase().includes("interrupt")) {
    return { kind: "turn-ended", outcome: "interrupted", finalText: undefined, detail: undefined };
  }
  return failed(errors.length > 0 ? errors : result.subtype);
};

/**
 * The user's answer as the SDK's permission result. Follows t3code `permissionResultFromDecision`
 * (`ClaudeAdapterV2.ts:5020-5083`): an allow for the session turns Claude's suggestions, or a
 * rule for the tool, into session permissions.
 */
const permissionResult = (input: {
  readonly toolName: string;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly suggestions: ReadonlyArray<PermissionUpdate> | undefined;
  readonly answer: ApprovalAnswer;
}): PermissionResult => {
  const { answer } = input;
  if (answer.decision === "allow") {
    if (answer.scope === "once") {
      return { behavior: "allow", updatedInput: input.toolInput, toolUseID: input.toolUseID };
    }
    const suggested = (input.suggestions ?? []).map((suggestion): PermissionUpdate => ({
      ...suggestion,
      destination: "session",
    }));
    return {
      behavior: "allow",
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      updatedPermissions:
        suggested.length > 0
          ? suggested
          : [
              {
                type: "addRules",
                rules: [{ toolName: input.toolName }],
                behavior: "allow",
                destination: "session",
              },
            ],
    };
  }
  const reason = answer.reason?.trim();
  return {
    behavior: "deny",
    message:
      reason === undefined || reason === ""
        ? "The human declined this tool call."
        : `The human declined this tool call and said:\n${reason}`,
    toolUseID: input.toolUseID,
  };
};

/** What a headless Thread tells Claude when it asks a question no one is there to answer. */
export const ASK_DENIED =
  "No one is watching this Regent Thread, so Regent cannot ask the human this now. It raised an attention item showing the human your question. If you can go on without the answer, do; otherwise end your turn and say what you need. The human answers with a Message.";
/** What a headless Thread tells Claude when it proposes a plan. */
export const PLAN_DENIED =
  "Regent showed your plan to the human in an attention item. Stop here and wait for the human's feedback or go-ahead, which comes as a Message.";

const MAX_DIALOG_DETAIL_CHARS = 2_000;

/** AskUserQuestion's questions, one per line, for the user to read. */
const questionsOf = (input: Record<string, unknown>): ReadonlyArray<string> => {
  const questions = input["questions"];
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((question) => {
    const text = stringField(question, "question");
    if (text === undefined) return [];
    const options = field(question, "options");
    const labels = Array.isArray(options)
      ? options.flatMap((option) => stringField(option, "label") ?? [])
      : [];
    return [labels.length === 0 ? text : `${text} (${labels.join(" / ")})`];
  });
};

/**
 * A request for a person that is not an approval, answered at once for a headless Thread
 * (amendment 9 of #1): what to report, and what to tell Claude. Undefined for an approval.
 */
const dialogFor = (
  toolName: string,
  toolInput: Record<string, unknown>,
):
  | {
      readonly event: Extract<DriverEvent, { readonly type: "dialog-cancelled" }>;
      readonly message: string;
    }
  | undefined => {
  const clip = (text: string) => text.slice(0, MAX_DIALOG_DETAIL_CHARS);
  if (toolName === "AskUserQuestion") {
    const questions = questionsOf(toolInput);
    return {
      event: {
        type: "dialog-cancelled",
        method: "AskUserQuestion",
        title: questions[0] ?? "",
        ...(questions.length === 0 ? {} : { detail: clip(questions.join("\n")) }),
      },
      message: ASK_DENIED,
    };
  }
  if (toolName === "ExitPlanMode") {
    const plan = stringField(toolInput, "plan");
    return {
      event: {
        type: "dialog-cancelled",
        method: "ExitPlanMode",
        title: "a plan to review",
        ...(plan === undefined || plan === "" ? {} : { detail: clip(plan) }),
      },
      message: PLAN_DENIED,
    };
  }
  return undefined;
};

/** A tool call's input for peek, cut short. */
const summarize = (input: unknown): string => {
  try {
    return (JSON.stringify(input ?? {}) ?? "").slice(0, TOOL_SUMMARY_MAX_CHARS);
  } catch {
    return "";
  }
};

const contentBlocks = (message: { readonly content?: unknown }): ReadonlyArray<unknown> =>
  Array.isArray(message.content) ? message.content : [];

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const stringField = (value: unknown, key: string): string | undefined => {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
};

export interface ClaudeDriverOptions {
  /** The SDK's `query`. Tests pass a fake. */
  readonly query?: typeof sdkQuery;
  /** The `claude` executable. Defaults to `claude` on the launch's PATH. */
  readonly claudePath?: string;
  /** The adapter plugin directory. Defaults to the repo's. */
  readonly pluginDir?: string;
}

export const makeClaudeDriver = (options: ClaudeDriverOptions = {}): HeadlessDriver => ({
  start: Effect.fn("ClaudeDriver.start")(function* (spec) {
    const query = options.query ?? sdkQuery;
    const claudePath = options.claudePath ?? findClaude(spec.env);
    if (claudePath === undefined) return yield* noClaude("start");
    // A session with a conversation is resumed; a new or never-used one is started by id. One
    // with turns but no conversation is lost: started by id, it would be a new, empty session.
    const sessionRef = spec.sessionRef ?? SecureRandom.uuidV4Unsafe();
    const transcript =
      spec.sessionRef === undefined
        ? undefined
        : claudeTranscriptState(claudeTranscriptPath(spec.env, spec.cwd, spec.sessionRef));
    const resume = transcript?.state === "conversation";
    if (transcript !== undefined && !resume && spec.mustResume) {
      return yield* new SessionLost({
        sessionRef,
        detail:
          transcript.state === "missing"
            ? "its transcript is missing"
            : "its transcript holds no conversation",
        ...(transcript.modifiedAt === undefined ? {} : { modifiedAt: transcript.modifiedAt }),
      });
    }

    const prompts = yield* Queue.unbounded<SDKUserMessage, Cause.Done>();
    const input = Stream.fromQueue(prompts).pipe(Stream.toAsyncIterable);
    const out = yield* Queue.unbounded<DriverEvent, Cause.Done>();
    const emit = (event: DriverEvent) => Queue.offer(out, event).pipe(Effect.asVoid);
    const exitDeferred = yield* Deferred.make<ProcessExit>();
    const spawned = yield* Deferred.make<WatchedProcess>();
    let stderrTail = "";
    /** The CLI, once the SDK has spawned it: a start interrupted before `stop` exists ends it. */
    let launched: WatchedProcess | undefined;
    yield* Effect.addFinalizer(() => Effect.suspend(() => launched?.terminate ?? Effect.void));
    /** Why the resume failed after the CLI started, if it did. */
    let resumeFailed: string | undefined;
    const lostOnExit = (): SessionLost | undefined => {
      const why =
        resumeFailed ??
        (resume && stderrTail.includes(CONVERSATION_NOT_FOUND)
          ? "Claude found no conversation to resume"
          : undefined);
      if (why === undefined) return undefined;
      // No `modifiedAt`: this process held the lease and may have written the file itself, so
      // a recent write says nothing about another writer.
      return new SessionLost({ sessionRef, detail: why });
    };

    const spawnClaudeCodeProcess = (spawnOptions: SpawnOptions): SpawnedProcess => {
      const watched = launchWatched({
        name: "regent-claude",
        command: spawnOptions.command,
        args: spawnOptions.args,
        cwd: spawnOptions.cwd ?? spec.cwd,
        env: spawnOptions.env,
        // Stop runs terminate 5 s after the SDK's close has sent its own TERM, so KILL follows at once.
        grace: Duration.zero,
        signal: spawnOptions.signal,
      });
      launched = watched;
      const child = watched.child;
      child.stderr?.setEncoding("utf8").on("data", (text: string) => {
        stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
      });
      child.once("exit", (code, signal) => {
        const lost = lostOnExit();
        Deferred.doneUnsafe(
          exitDeferred,
          Effect.succeed({
            code: code ?? undefined,
            detail:
              signal !== null
                ? `claude exited on ${signal}`
                : `claude exited with code ${code}${code === 0 || stderrTail === "" ? "" : `: ${stderrTail.trim().split("\n").at(-1)}`}`,
            ...(lost === undefined ? {} : { resumeFailed: lost }),
          }),
        );
      });
      Deferred.doneUnsafe(spawned, Effect.succeed(watched));
      return child as unknown as SpawnedProcess;
    };

    // The callbacks below run as SDK promises, outside this fiber.
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    /** Approvals waiting for the user, by the SDK's tool-use id. */
    const pendingApprovals = new Map<
      string,
      { readonly answer: Deferred.Deferred<ApprovalAnswer>; readonly signal: AbortSignal }
    >();

    const canUseToolEffect = Effect.fn("ClaudeDriver.canUseTool")(function* (
      toolName: string,
      toolInput: Record<string, unknown>,
      callback: Parameters<CanUseTool>[2],
    ) {
      // A child asks its parent instead, with regent_ask (#51); a parentless Thread's question
      // stays an attention item (amendment 9 of #1).
      if (toolName === "AskUserQuestion" && spec.hasParent === true) {
        return {
          behavior: "deny",
          message: ASK_REDIRECT,
          toolUseID: callback.toolUseID,
        } satisfies PermissionResult;
      }
      const dialog = dialogFor(toolName, toolInput);
      if (dialog !== undefined) {
        yield* emit(dialog.event);
        return {
          behavior: "deny",
          message: dialog.message,
          toolUseID: callback.toolUseID,
        } satisfies PermissionResult;
      }
      const requestId = callback.toolUseID;
      const answer = yield* Deferred.make<ApprovalAnswer>();
      pendingApprovals.set(requestId, { answer, signal: callback.signal });
      yield* emit({
        type: "approval-requested",
        request: {
          requestId,
          tool: toolName,
          input: toolInput,
          suggestions: callback.suggestions ?? [],
          ...(callback.title === undefined ? {} : { title: callback.title }),
          ...(callback.decisionReason === undefined ? {} : { reason: callback.decisionReason }),
          ...(callback.blockedPath === undefined ? {} : { blockedPath: callback.blockedPath }),
        },
      });
      // Claude withdraws a request by aborting its signal: on an interrupt, or when it closes.
      const withdrawn = Effect.callback<"withdrawn">((resume) => {
        const abort = () => resume(Effect.succeed("withdrawn"));
        callback.signal.addEventListener("abort", abort, { once: true });
        if (callback.signal.aborted) abort();
        return Effect.sync(() => callback.signal.removeEventListener("abort", abort));
      });
      const settled = yield* Effect.raceFirst(Deferred.await(answer), withdrawn).pipe(
        Effect.ensuring(Effect.sync(() => pendingApprovals.delete(requestId))),
      );
      if (settled === "withdrawn") {
        yield* emit({ type: "approval-withdrawn", requestId });
        return {
          behavior: "deny",
          message: "The request was withdrawn.",
          interrupt: true,
          toolUseID: requestId,
        } satisfies PermissionResult;
      }
      return permissionResult({
        toolName,
        toolInput,
        toolUseID: requestId,
        suggestions: callback.suggestions,
        answer: settled,
      });
    });

    const canUseTool: CanUseTool = (toolName, toolInput, callback) =>
      runPromise(canUseToolEffect(toolName, toolInput, callback));

    // MCP elicitations are cancelled, never declined: the user made no choice (t3code
    // `ClaudeAdapterV2.ts:13817-13830`).
    const onElicitation: OnElicitation = (request) =>
      runPromise(
        emit({
          type: "dialog-cancelled",
          method: "MCP elicitation",
          title: `${request.serverName}: ${request.message}`,
          ...(request.mode === "url" && request.url !== undefined ? { detail: request.url } : {}),
        }).pipe(Effect.as({ action: "cancel" } satisfies ElicitationResult)),
      );

    const role = sdkLaunchOptions(spec.launchArgs);
    // The Thread's effort goes as the SDK's `effort`, so `regent set` can change it live, and the
    // variable, which would pin it, is dropped (#808). Without one, a role's variable stands, and
    // pins the effort: a new one then takes a new launch.
    const { [EFFORT_VARIABLE]: roleEffort, ...envWithoutEffort } = spec.env;
    const env = spec.effort === undefined ? spec.env : envWithoutEffort;
    const effortPinned = spec.effort === undefined && roleEffort !== undefined;
    const sdkOptions: Options = {
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(role.appendSystemPrompt === undefined ? {} : { append: role.appendSystemPrompt }),
      },
      settingSources: ["user", "project", "local"],
      includePartialMessages: true,
      permissionMode: spec.permissionMode as SdkPermissionMode,
      cwd: spec.cwd,
      pathToClaudeCodeExecutable: claudePath,
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(spec.effort === undefined ? {} : { effort: spec.effort as SdkEffort }),
      // Artifacts headless (#207; see the header).
      env: { CLAUDE_CODE_ARTIFACT: "1", ...env },
      plugins: [{ type: "local", path: options.pluginDir ?? ADAPTER_PLUGIN_DIR }, ...role.plugins],
      ...(role.additionalDirectories.length === 0
        ? {}
        : { additionalDirectories: role.additionalDirectories }),
      ...(Object.keys(role.extraArgs).length === 0 ? {} : { extraArgs: role.extraArgs }),
      ...(resume ? { resume: sessionRef } : { sessionId: sessionRef }),
      canUseTool,
      onElicitation,
      stderr: () => {},
      spawnClaudeCodeProcess,
      // No `supportedDialogKinds`, so Claude raises no dialog headless (see the header). A
      // `resume_return` that comes anyway fails the resume; anything else is cancelled.
      onUserDialog: (request) => {
        if (request.dialogKind === "resume_return" && resume && resumeFailed === undefined) {
          resumeFailed = "Claude asked whether to compact the session before resuming it";
          // The process ends here; its exit reports the failed resume.
          running.close();
        }
        return Promise.resolve({ behavior: "cancelled" });
      },
    };
    const running: Query = yield* Effect.try({
      try: () => query({ prompt: input, options: sdkOptions }),
      catch: (cause) => new DriverError({ operation: "start", detail: String(cause) }),
    });

    const watched = yield* Deferred.await(spawned).pipe(
      Effect.timeoutOrElse({
        duration: SPAWN_TIMEOUT,
        orElse: () =>
          Effect.sync(() => running.close()).pipe(
            Effect.andThen(
              Effect.fail(
                new DriverError({
                  operation: "start",
                  detail: "the Agent SDK never started claude",
                }),
              ),
            ),
          ),
      }),
    );
    const pid = watched.pid;
    const started = processStart(pid);
    if (started === undefined) {
      yield* watched.terminate;
      return yield* new DriverError({
        operation: "start",
        detail: `could not read the start time of claude (pid ${pid})`,
      });
    }

    let inTurn = false;
    /** The skills the latest turn opened with, once one has. */
    let sessionSkills: ReadonlyArray<string> | undefined;
    let stopping = false;
    /** Steers Claude holds for the running turn and has not started. */
    const pendingSteers = new Set<string>();
    /** Commands Claude started: a later `cancelled` for one is the interrupt of its turn. */
    const startedCommands = new Set<string>();
    let interruptRequested = false;
    let currentSession = sessionRef;
    let partial: { id: string; started: number; blocks: Map<number, string> } | undefined;
    // A snapshot can follow the next message_start. Keep only outstanding ids, never text.
    const pendingText = new Map<string, Array<string>>();
    const toolNames = new Map<string, string>();
    const wakeupCalls = new Set<string>();
    let wakeupAt: number | undefined;
    let backgroundTasks = 0;
    /** What this turn's messages said about a failure, for its result to class (#424). */
    let turnErrors: Omit<SdkTurnErrors, "apiErrorStatus"> = {};

    const startTurn = Effect.gen(function* () {
      if (inTurn) return;
      inTurn = true;
      // A scheduled wakeup that is due has now started its turn.
      if (wakeupAt !== undefined && (yield* Clock.currentTimeMillis) >= wakeupAt) {
        wakeupAt = undefined;
      }
      yield* emit({ type: "turn-started" });
    });

    const endTurn = (
      reading: Extract<ResultReading, { kind: "turn-ended" }>,
      refs: ReadonlyArray<string>,
    ) =>
      Effect.suspend(() => {
        if (!inTurn) return Effect.void;
        inTurn = false;
        partial = undefined;
        pendingText.clear();
        // A steer still unread is late: Claude runs it next, as a prompt of its own.
        pendingSteers.clear();
        // Whatever ended it, the turn an interrupt was asked for is over: a later steer's
        // stray `aborted_*` result must not read as an interruption.
        interruptRequested = false;
        turnErrors = {};
        return emit({
          type: "turn-ended",
          outcome: reading.outcome,
          finalText: reading.finalText,
          promptRefs: refs,
          ...(reading.detail === undefined ? {} : { detail: reading.detail }),
          ...(reading.failure === undefined ? {} : { failure: reading.failure }),
        });
      });

    const steerRead = (ref: string) =>
      Effect.suspend(() =>
        pendingSteers.delete(ref) ? emit({ type: "steer-read", ref }) : Effect.void,
      );

    /** Claude's account of a queued command: started, or dropped unread. */
    const onLifecycle = Effect.fn("ClaudeDriver.onLifecycle")(function* (
      ref: string,
      state: string,
    ) {
      if (state === "started") {
        startedCommands.add(ref);
        // A prompt queued behind the last turn starts the next one here, as its hook does (#65).
        yield* startTurn;
        return yield* steerRead(ref);
      }
      if (state === "completed") {
        startedCommands.delete(ref);
        return;
      }
      if (state !== "cancelled" && state !== "discarded" && state !== "refused") return;
      if (startedCommands.delete(ref)) return;
      pendingSteers.delete(ref);
      yield* emit({ type: "input-dropped", ref });
    });

    const handle = Effect.fn("ClaudeDriver.handle")(function* (message: SDKMessage) {
      // Not in the SDK's types at 0.3.332, but sent by the CLI (t3code `claudePromptLifecycle`).
      if ((message as { readonly type: string }).type === "command_lifecycle") {
        const ref = stringField(message, "command_uuid");
        const state = stringField(message, "state");
        if (ref !== undefined && state !== undefined) yield* onLifecycle(ref, state);
        return;
      }
      if (message.type === "stream_event") {
        if (!inTurn || message.parent_tool_use_id !== null || message.session_id !== currentSession)
          return;
        const event = message.event;
        if (event.type === "message_start") {
          partial = { id: event.message.id, started: 0, blocks: new Map() };
          return;
        }
        if (partial === undefined) return;
        if (event.type === "message_stop") {
          partial = undefined;
          return;
        }
        if (event.type === "content_block_stop") {
          partial.blocks.delete(event.index);
          return;
        }
        if (event.type === "content_block_start" && event.content_block.type === "text") {
          const textId = `${partial.id}:text:${partial.started++}`;
          partial.blocks.set(event.index, textId);
          const ids = pendingText.get(partial.id) ?? [];
          ids.push(textId);
          pendingText.set(partial.id, ids);
          const text = event.content_block.text;
          if (text) yield* emit({ type: "text-delta", textId, text });
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          const textId = partial.blocks.get(event.index);
          const text = event.delta.text;
          if (textId !== undefined && text) yield* emit({ type: "text-delta", textId, text });
        }
        return;
      }
      if (message.type !== "result") {
        const echoed = field(message, "user_message_uuids");
        if (Array.isArray(echoed)) {
          for (const ref of echoed) if (typeof ref === "string") yield* steerRead(ref);
        }
      }
      switch (message.type) {
        case "system": {
          if (message.subtype === "init") {
            yield* emit({ type: "model-reported", model: message.model });
            sessionSkills = message.skills;
            if (message.session_id !== currentSession) {
              partial = undefined;
              pendingText.clear();
              currentSession = message.session_id;
              yield* emit({ type: "session-changed", sessionRef: message.session_id });
            }
            // Claude opens every turn with init, one it starts by itself too, right after its
            // UserPromptSubmit hook (#268; t3code `isClaudeTurnStartMessage`). Its first
            // assistant message can come seconds later.
            return yield* startTurn;
          }
          if (message.subtype === "background_tasks_changed") {
            backgroundTasks = message.tasks.filter(
              (task) => field(task, "ambient") !== true,
            ).length;
          }
          return;
        }
        case "assistant": {
          if (message.parent_tool_use_id !== null) return;
          if (message.session_id && message.session_id !== currentSession) return;
          yield* startTurn;
          if (message.error !== undefined) turnErrors = { ...turnErrors, error: message.error };
          for (const [index, block] of contentBlocks(message.message).entries()) {
            const type = stringField(block, "type");
            if (type === "text") {
              const text = stringField(block, "text") ?? "";
              const ids = pendingText.get(message.message.id);
              const textId = ids?.shift();
              if (ids?.length === 0) pendingText.delete(message.message.id);
              if (text.length > 0)
                yield* emit({
                  type: "activity",
                  activity: {
                    kind: "text",
                    text,
                    ...(textId === undefined ? {} : { textId }),
                    ...(message.uuid ? { nativeId: `${message.uuid}:${index}` } : {}),
                  },
                });
            } else if (type === "tool_use") {
              const id = stringField(block, "id") ?? "";
              const tool = stringField(block, "name") ?? "tool";
              toolNames.set(id, tool);
              if (tool === "ScheduleWakeup") wakeupCalls.add(id);
              yield* emit({
                type: "activity",
                activity: {
                  kind: "tool-started",
                  ...(id === "" ? {} : { toolId: id }),
                  tool,
                  summary: summarize(field(block, "input")),
                },
              });
            }
          }
          return;
        }
        case "rate_limit_event": {
          // The last rejection in a turn says when its limit resets (#424).
          const info = message.rate_limit_info;
          if (info.status === "rejected" && info.resetsAt !== undefined) {
            turnErrors = { ...turnErrors, rejectedResetsAt: info.resetsAt };
          }
          return;
        }
        case "user": {
          if (message.parent_tool_use_id !== null) return;
          for (const block of contentBlocks(message.message)) {
            if (stringField(block, "type") !== "tool_result") continue;
            const id = stringField(block, "tool_use_id") ?? "";
            if (wakeupCalls.delete(id)) {
              // stop:true reports scheduledFor 0, and a failed call clears the wakeup too.
              const scheduledFor = field(message.tool_use_result, "scheduledFor");
              wakeupAt =
                typeof scheduledFor === "number" && scheduledFor > 0 ? scheduledFor : undefined;
            }
            yield* emit({
              type: "activity",
              activity: {
                kind: "tool-ended",
                ...(id === "" ? {} : { toolId: id }),
                tool: toolNames.get(id) ?? "tool",
                isError: field(block, "is_error") === true,
              },
            });
            toolNames.delete(id);
          }
          return;
        }
        case "result": {
          if (
            resume &&
            message.subtype !== "success" &&
            message.errors.some((error) => error.startsWith(CONVERSATION_NOT_FOUND))
          ) {
            resumeFailed ??= "Claude found no conversation to resume";
          }
          const reading = readResult(message, interruptRequested, turnErrors);
          if (reading.kind === "ignore") return;
          return yield* endTurn(reading, message.user_message_uuids ?? []);
        }
      }
    });

    // Iterate the Query itself (see the header). Ends when the CLI's output ends.
    yield* Stream.fromAsyncIterable(
      { [Symbol.asyncIterator]: () => running },
      (cause) => cause,
    ).pipe(
      Stream.runForEach(handle),
      Effect.catch((cause) =>
        // After interrupt() or stop, the iterator's exception is the expected cut-off.
        stopping || interruptRequested
          ? Effect.void
          : Effect.logWarning("The Claude message stream failed", {
              threadId: spec.threadId,
              cause: String(cause),
            }).pipe(
              Effect.andThen(
                endTurn(
                  {
                    kind: "turn-ended",
                    outcome: "failed",
                    finalText: undefined,
                    detail: String(cause),
                  },
                  [],
                ),
              ),
            ),
      ),
      Effect.andThen(
        endTurn(
          { kind: "turn-ended", outcome: "interrupted", finalText: undefined, detail: undefined },
          [],
        ),
      ),
      Effect.ensuring(Queue.end(out)),
      // With no one reading its messages the CLI is useless: end its input so it exits, and
      // its exit puts any unread prompt back in the inbox.
      Effect.ensuring(Queue.end(prompts)),
      Effect.forkScoped,
    );
    // An iterator that never ends after the CLI exited must not hold the events open.
    yield* Deferred.await(exitDeferred).pipe(
      Effect.andThen(Effect.sleep(DRAIN_AFTER_EXIT)),
      Effect.andThen(Queue.end(out)),
      Effect.forkScoped,
    );

    const exited = Deferred.await(exitDeferred);
    const awaitExit = (within: Duration.Duration) =>
      exited.pipe(
        Effect.timeoutOption(within),
        Effect.map((exit) => exit._tag === "Some"),
      );

    /**
     * Whether `/name` runs the skill of that name: Claude would answer one it does not list with
     * an error, unread. A skill from claude.ai has a command of a shorter name, and its own full
     * name as an alias (#904).
     *
     * A command can also be no skill, or another one, once the selected skill is gone. So the skill
     * must be one the session has. Claude says that only as a turn opens: before the first, its own
     * commands go as text, since `/clear` looks the same as a skill it comes with. A name with
     * several commands, and a plain name that is only an alias, can be another's too.
     */
    const runsAsCommand = (skill: string) =>
      Effect.tryPromise({
        try: () => running.supportedCommands(),
        catch: (cause) =>
          new DriverError({ operation: "list Claude's commands", detail: String(cause) }),
      }).pipe(
        Effect.timeout(COMMANDS_TIMEOUT),
        Effect.map((commands) => {
          const named = commands.filter(({ name }) => name === skill);
          const found =
            named.length > 0 || !skill.includes(":")
              ? named
              : commands.filter(({ aliases }) => aliases?.includes(skill) === true);
          if (found.length !== 1 || /\s/.test(skill)) return false;
          return sessionSkills?.includes(skill) ?? found[0]!.builtin !== true;
        }),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Hands Claude a user message. `later` runs after the running turn (the `queue` mode);
     * `next` goes into it at the next tool boundary (a steer).
     */
    const offer = Effect.fn("ClaudeDriver.offer")(function* (
      { deliveryId, text: readable, skill, handOver }: PromptInput,
      priority: "later" | "next",
    ) {
      const operation = priority === "next" ? "steer" : "deliver a prompt";
      const gone = Effect.gen(function* () {
        return stopping || (yield* Deferred.isDone(exitDeferred));
      });
      if (yield* gone) return yield* new DriverError({ operation, detail: "claude has exited" });
      // Claude takes no command into a running turn: a steered one would wait for the next (#900).
      const steers = priority === "next" && inTurn;
      const text =
        skill !== undefined && !steers && (yield* runsAsCommand(skill.name))
          ? `/${skill.name} ${skill.args}`.trimEnd()
          : readable;
      // The send is recorded just before the offer onto the input stream (#412). It can take a
      // moment, so the process is checked again after it, and the turn read only then.
      yield* handOver(text);
      if (yield* gone) return yield* new DriverError({ operation, detail: "claude has exited" });
      const ref = claudePromptUuid(deliveryId) as NonNullable<SDKUserMessage["uuid"]>;
      const disposition = inTurn ? ("queued" as const) : ("started" as const);
      // Registered before the offer: Claude can start the steer before the offer returns.
      if (priority === "next" && inTurn) pendingSteers.add(ref);
      const offered = yield* Queue.offer(prompts, {
        type: "user",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
        priority,
        uuid: ref,
        session_id: currentSession,
      });
      if (!offered) {
        pendingSteers.delete(ref);
        return yield* new DriverError({ operation, detail: "claude is stopping" });
      }
      yield* startTurn;
      return { disposition, ref };
    });

    const stopInOrder = Effect.gen(function* () {
      // An interrupt already asked for this turn is not asked again: on a daemon stop, the
      // Supervisor has waited for it already (#435).
      if (inTurn && !interruptRequested) {
        interruptRequested = true;
        yield* Effect.tryPromise({
          try: () => running.interrupt(),
          catch: (cause) => new DriverError({ operation: "interrupt", detail: String(cause) }),
        }).pipe(Effect.timeoutOption(INTERRUPT_TIMEOUT), Effect.ignore);
      }
      // Ending the input is how a streaming CLI is told to exit.
      yield* Queue.end(prompts);
      if (yield* awaitExit(EXIT_AFTER_INPUT_END)) return yield* exited;
      running.close();
      if (yield* awaitExit(EXIT_AFTER_CLOSE)) return yield* exited;
      yield* watched.terminate;
      return yield* exited;
    });
    /**
     * Runs once: a second stop, such as the scope's after the Supervisor's, waits for the exit
     * rather than starting the waits again. Cutting a stop short kills claude, so a caller's
     * timeout bounds it: the Supervisor's shutdown, within the daemon's stop grace (#435).
     */
    const stop: Effect.Effect<ProcessExit> = Effect.gen(function* () {
      if (stopping || (yield* Deferred.isDone(exitDeferred))) return yield* exited;
      stopping = true;
      return yield* stopInOrder.pipe(Effect.onInterrupt(() => watched.terminate));
    });
    yield* Effect.addFinalizer(() => stop);

    return {
      pid,
      processStart: started,
      get sessionRef() {
        return currentSession;
      },
      prompt: (input) => offer(input, "later"),
      steer: (input) => offer(input, "next"),
      interrupt: Effect.suspend(() => {
        if (!inTurn) return Effect.void;
        interruptRequested = true;
        return Effect.tryPromise({
          try: () => running.interrupt(),
          catch: (cause) => new DriverError({ operation: "interrupt", detail: String(cause) }),
        }).pipe(Effect.asVoid);
      }),
      events: Stream.fromQueue(out),
      exited,
      stop,
      answerApproval: (requestId, answer) =>
        Effect.suspend(() => {
          const pending = pendingApprovals.get(requestId);
          // A withdrawn request may still be in the map for a moment; it can no longer run.
          return pending === undefined || pending.signal.aborted
            ? Effect.succeed(false)
            : Deferred.succeed(pending.answer, answer);
        }),
      // A cleared effort restarts: a live clear would fall back to the model's default, not the
      // user's settings (t3code restarts for it, `ClaudeAdapterV2.ts:2418-2427`, commit 73c1866).
      applySettings: (settings) =>
        Effect.suspend(() => {
          const problem =
            notLive(settings, ["model", "permissionMode", "effort"]) ??
            (typeof settings.effort === "string" && effortPinned
              ? new DriverError({
                  operation: "apply settings",
                  detail: `${EFFORT_VARIABLE} in the launch env pins the effort`,
                })
              : undefined);
          if (problem !== undefined) return Effect.fail(problem);
          return Effect.tryPromise({
            try: async () => {
              if (settings.model !== undefined) await running.setModel(settings.model);
              if (settings.permissionMode !== undefined) {
                await running.setPermissionMode(settings.permissionMode as SdkPermissionMode);
              }
              if (typeof settings.effort === "string") {
                await running.applyFlagSettings({ effortLevel: settings.effort as SdkEffort });
              }
            },
            catch: (cause) =>
              new DriverError({ operation: "apply settings", detail: String(cause) }),
          });
        }),
      pendingWork: Clock.currentTimeMillis.pipe(
        Effect.map((now) => backgroundTasks > 0 || (wakeupAt !== undefined && wakeupAt > now)),
      ),
    } satisfies HeadlessProcess;
  }),
});
