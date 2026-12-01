/**
 * The Claude Driver: runs a Thread's Claude session Headless through the Agent SDK's `query()`
 * with streaming input, and turns its messages into Driver events.
 *
 * Its turn events keep the process warm and cross-check the Turn ledger, which comes from the
 * Adapter plugin's hooks (`turnLedger: "hooks"`, ADR-0007). The plugin is loaded into every
 * session it starts, so the ledger works whether or not Ben installed the plugin.
 *
 * Follows t3code's Claude adapter (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md:
 * - The prompt is a queue-backed async iterable (`:1753-1760`), and the `Query` object itself is
 *   iterated, not its raw generator, whose `return()` deadlocks interruption (`:1236-1240`).
 * - The CLI runs under a `/bin/sh` pipe watchdog in its own process group, killed whole on
 *   exit (`spawnClaudeProcessGroup`, `:421-490`), so it dies with the Daemon (amendment 5).
 * - New versus resume (`:14379-14384`): a session id with a transcript is resumed; a fresh one
 *   is passed as `sessionId`. Reusing `sessionId` on a session with turns fails "already in use".
 * - Lost sessions (#14): a session with turns whose transcript is missing or holds no
 *   conversation (`claudeTranscriptState`, `:15529-15564`) cannot be resumed, and neither can one
 *   Claude answers "No conversation found with session ID:" for, as a result error or on stderr
 *   (`:418-419,2007-2035`). Either is a `SessionLost`, which the Daemon recovers from.
 * - The `resume_return` dialog ("compact or keep history" on resuming an old session,
 *   `:13972-14030,14435`) is not declared in `supportedDialogKinds`, so Claude never raises it
 *   Headless and resumes with the full history. One that arrives anyway is a failed resume
 *   (amendment 14 of #1): it is cancelled and the process ends. t3code declares it and asks the
 *   user instead.
 * - The result classifier (`terminalStatusFromResult`, `:5228-5259`): `aborted_*` terminal
 *   reasons are interruptions, and a `success` result carrying `is_error`, a 429, or a 529 is a
 *   failure (amendment 7). The extra mid-turn result a steer produces is ignored
 *   (`:13122-13145`): an `aborted_*` result regent did not ask for can only come from one.
 * - After `interrupt()`, the stream's exception is a normal cut-off (`finalizeActiveTurnAfterQueryExit`,
 *   `:10832-10887`): the turn is `interrupted`, never `failed`.
 * - A steer is a user message with `priority: "next"` and a fresh uuid (`:15312-15472`); `"now"`
 *   would cancel the tool calls in flight. It is read once Claude starts it (`command_lifecycle`
 *   `started`) or echoes its uuid, and dropped if Claude cancels, discards, or refuses it
 *   (`markSteersAccepted`, `:10279-10328`).
 * - Interrupt is `query.interrupt()` (`:15161-15247`); the Supervisor times it out.
 * - Pending background work keeps the process warm (`hasPendingBackgroundWork`,
 *   `:15576-15609`): the `background_tasks_changed` level and a pending `ScheduleWakeup`
 *   (`:6864-6930`). Activity-free (`ambient`) tasks do not count.
 * Deviations:
 * - `settingSources` is passed explicitly (ADR-0003); t3code leaves it out (`:2613`).
 * - `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` is not set (t3code sets it, `:1786-1800`): regent
 *   picks up a cut-off turn with its own Continuation (#13), and two "continue" signals would
 *   make the agent repeat work.
 * - No `resumeSessionAt` trimming, canUseTool, MCP injection, or usage accounting: Approvals
 *   arrive with #12 and lost sessions with #14.
 * - Stop interrupts a running turn, then ends the input so the CLI exits, and resolves on the
 *   child's exit (prior-art comment on #1, section 6). t3code closes the query and moves on.
 * - Interrupt keeps the process (#1, "Interrupt keeps the process"); t3code always closes the
 *   query after `interrupt()` (`:15205`). A spike against Claude Code 2.x with the SDK at
 *   0.3.332 confirmed the query takes more input after `interrupt()` and runs it as a new turn.
 * - A steer still unread when its turn ends is late: Claude runs it as its next prompt, as
 *   t3code notes (`:10360-10364`). It is not reported here; the Supervisor settles it at the
 *   turn's end.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The Agent SDK spawns claude through a Node ChildProcess hook, and the transcript and PATH checks are synchronous.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  type Options,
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
  type BirthSpec,
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  SessionLost,
  type HeadlessProcess,
  type ProcessExit,
  type TurnOutcome,
} from "../headless/Driver.ts";
import { processStart } from "../headless/processIdentity.ts";

/** The Adapter plugin, loaded into every session the Driver starts. */
export const ADAPTER_PLUGIN_DIR = NodePath.resolve(import.meta.dirname, "../../plugins/regent");

const SPAWN_TIMEOUT = Duration.seconds(30);
const INTERRUPT_TIMEOUT = Duration.seconds(10);
const EXIT_AFTER_INPUT_END = Duration.seconds(5);
const EXIT_AFTER_CLOSE = Duration.seconds(5);
/** After the CLI exits, how long its message stream may take to drain. */
const DRAIN_AFTER_EXIT = Duration.seconds(2);
const TOOL_SUMMARY_MAX_CHARS = 200;
const STDERR_TAIL_CHARS = 2_000;

/**
 * Stops the CLI's process group when fd 3 reaches EOF, which happens only when the Daemon
 * dies: the CLI keeps working after its stdio pipes close. Same as the pi Driver's watchdog
 * (`src/pi/rpc.ts`). `$1` is the cwd, entered by the shell rather than as a native cwd.
 */
const CLAUDE_GROUP_WATCH_SCRIPT = [
  "{ trap '' TERM; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

const signalGroup = (pid: number, signal: NodeJS.Signals) => {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
};

/** The `claude` on the launch's PATH, the installed CLI. */
const findClaude = (env: Readonly<Record<string, string>>): string | undefined => {
  for (const dir of (env["PATH"] ?? "").split(NodePath.delimiter)) {
    if (dir === "") continue;
    const candidate = NodePath.join(dir, "claude");
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
};

/**
 * Where Claude Code keeps a session's transcript: `<config>/projects/<cwd, non-alphanumerics as
 * "-">/<session>.jsonl`, with the config directory from `CLAUDE_CONFIG_DIR` (t3code
 * `claudeTranscriptState`, `ClaudeAdapterV2.ts:15529-15564`).
 */
export const claudeTranscriptPath = (
  env: Readonly<Record<string, string>>,
  cwd: string,
  sessionId: string,
): string =>
  NodePath.join(
    env["CLAUDE_CONFIG_DIR"] ?? NodePath.join(NodeOS.homedir(), ".claude"),
    "projects",
    cwd.replace(/[^A-Za-z0-9]/g, "-"),
    `${sessionId}.jsonl`,
  );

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
 * Projects' folders; regent's Threads keep their cwd, so only the cwd's is read.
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
 * Claude Code's names for Permission modes, which the CLI takes as given. The SDK's type
 * still calls `manual` `default`.
 */
type SdkPermissionMode = NonNullable<Options["permissionMode"]>;

export type ResultReading =
  | { readonly kind: "ignore" }
  | {
      readonly kind: "turn-ended";
      readonly outcome: TurnOutcome;
      readonly finalText: string | undefined;
      readonly detail: string | undefined;
    };

/**
 * What a `result` means for the turn. `interruptRequested`: regent asked this turn to stop.
 */
export const readResult = (
  result: SDKResultMessage,
  interruptRequested: boolean,
): ResultReading => {
  const aborted =
    result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools";
  if (aborted && !interruptRequested) return { kind: "ignore" };
  if (aborted) {
    return { kind: "turn-ended", outcome: "interrupted", finalText: undefined, detail: undefined };
  }
  if (result.subtype === "success") {
    const status = result.api_error_status;
    if (result.is_error || status === 429 || status === 529) {
      return {
        kind: "turn-ended",
        outcome: "failed",
        finalText: undefined,
        detail:
          status === 429
            ? "Claude API rate limit reached."
            : result.result.length > 0
              ? result.result
              : "Claude reported an error.",
      };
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
  return {
    kind: "turn-ended",
    outcome: "failed",
    finalText: undefined,
    detail: errors.length > 0 ? errors : result.subtype,
  };
};

/** A tool call's input for Peek, cut short. */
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
  /** The Adapter plugin directory. Defaults to the repo's. */
  readonly pluginDir?: string;
}

/** The hidden TUI's command line for a birth (#1, "Driver interface"; #11). */
export const birthArgv = (input: {
  readonly claude: string;
  readonly pluginDir: string;
  readonly spec: BirthSpec;
}): ReadonlyArray<string> => [
  input.claude,
  "--session-id",
  input.spec.sessionId,
  "--model",
  input.spec.model,
  "--permission-mode",
  input.spec.permissionMode,
  // The Adapter's hooks report the birth turn, as they do for the Driver's own sessions.
  "--plugin-dir",
  input.pluginDir,
  // After `--`, so a first Message that starts with "-" is never read as a flag.
  "--",
  input.spec.prompt,
];

const noClaude = (operation: string) =>
  new DriverError({
    operation,
    detail: "no claude executable on PATH. Install Claude Code, or put it on the Daemon's PATH.",
  });

export const makeClaudeDriver = (options: ClaudeDriverOptions = {}): HeadlessDriver => ({
  turnLedger: "hooks",
  birthCommand: (spec) =>
    Effect.suspend(() => {
      const claude = options.claudePath ?? findClaude(spec.env);
      if (claude === undefined) return Effect.fail(noClaude("be born in a hidden TUI"));
      return Effect.succeed({
        argv: birthArgv({ claude, pluginDir: options.pluginDir ?? ADAPTER_PLUGIN_DIR, spec }),
        transcriptPath: claudeTranscriptPath(spec.env, spec.cwd, spec.sessionId),
      });
    }),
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
    const spawned = yield* Deferred.make<number>();
    let stderrTail = "";
    /** Why the resume failed after the CLI started, if it did. */
    let resumeFailed: string | undefined;
    const lostOnExit = (): SessionLost | undefined => {
      const why =
        resumeFailed ??
        (resume && stderrTail.includes(CONVERSATION_NOT_FOUND)
          ? "Claude found no conversation to resume"
          : undefined);
      if (why === undefined) return undefined;
      const now = claudeTranscriptState(claudeTranscriptPath(spec.env, spec.cwd, sessionRef));
      return new SessionLost({
        sessionRef,
        detail: why,
        ...(now.modifiedAt === undefined ? {} : { modifiedAt: now.modifiedAt }),
      });
    };

    const spawnClaudeCodeProcess = (spawnOptions: SpawnOptions): SpawnedProcess => {
      const child = NodeChildProcess.spawn(
        "/bin/sh",
        [
          "-c",
          CLAUDE_GROUP_WATCH_SCRIPT,
          "regent-claude",
          spawnOptions.cwd ?? spec.cwd,
          spawnOptions.command,
          ...spawnOptions.args,
        ],
        {
          env: spawnOptions.env,
          signal: spawnOptions.signal,
          stdio: ["pipe", "pipe", "pipe", "pipe"],
          detached: true,
        },
      );
      child.stderr?.setEncoding("utf8").on("data", (text: string) => {
        stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
      });
      child.on("error", () => {});
      child.once("exit", (code, signal) => {
        if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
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
      if (child.pid !== undefined) Deferred.doneUnsafe(spawned, Effect.succeed(child.pid));
      return child as unknown as SpawnedProcess;
    };

    const sdkOptions: Options = {
      systemPrompt: { type: "preset", preset: "claude_code" },
      settingSources: ["user", "project", "local"],
      permissionMode: spec.permissionMode as SdkPermissionMode,
      cwd: spec.cwd,
      pathToClaudeCodeExecutable: claudePath,
      model: spec.model,
      env: spec.env,
      plugins: [{ type: "local", path: options.pluginDir ?? ADAPTER_PLUGIN_DIR }],
      ...(resume ? { resume: sessionRef } : { sessionId: sessionRef }),
      stderr: () => {},
      spawnClaudeCodeProcess,
      // No `supportedDialogKinds`, so Claude raises no dialog Headless (see the header). A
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

    const pid = yield* Deferred.await(spawned).pipe(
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
    const started = processStart(pid);
    if (started === undefined) {
      signalGroup(pid, "SIGKILL");
      return yield* new DriverError({
        operation: "start",
        detail: `could not read the start time of claude (pid ${pid})`,
      });
    }

    let inTurn = false;
    let stopping = false;
    /** Steers Claude holds for the running turn and has not started. */
    const pendingSteers = new Set<string>();
    /** Commands Claude started: a later `cancelled` for one is the interrupt of its turn. */
    const startedCommands = new Set<string>();
    let interruptRequested = false;
    let currentSession = sessionRef;
    const toolNames = new Map<string, string>();
    const wakeupCalls = new Set<string>();
    let wakeupAt: number | undefined;
    let backgroundTasks = 0;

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
        // A steer still unread is late: Claude runs it next, as a prompt of its own.
        pendingSteers.clear();
        // Whatever ended it, the turn an interrupt was asked for is over: a later steer's
        // stray `aborted_*` result must not read as an interruption.
        interruptRequested = false;
        return emit({
          type: "turn-ended",
          outcome: reading.outcome,
          finalText: reading.finalText,
          promptRefs: refs,
          ...(reading.detail === undefined ? {} : { detail: reading.detail }),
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
      if (message.type !== "result") {
        const echoed = field(message, "user_message_uuids");
        if (Array.isArray(echoed)) {
          for (const ref of echoed) if (typeof ref === "string") yield* steerRead(ref);
        }
      }
      switch (message.type) {
        case "system": {
          if (message.subtype === "init" && message.session_id !== currentSession) {
            currentSession = message.session_id;
            return yield* emit({ type: "session-changed", sessionRef: message.session_id });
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
          yield* startTurn;
          for (const block of contentBlocks(message.message)) {
            const type = stringField(block, "type");
            if (type === "text") {
              const text = stringField(block, "text") ?? "";
              if (text.length > 0)
                yield* emit({ type: "activity", activity: { kind: "text", text } });
            } else if (type === "tool_use") {
              const id = stringField(block, "id") ?? "";
              const tool = stringField(block, "name") ?? "tool";
              toolNames.set(id, tool);
              if (tool === "ScheduleWakeup") wakeupCalls.add(id);
              yield* emit({
                type: "activity",
                activity: {
                  kind: "tool-started",
                  tool,
                  summary: summarize(field(block, "input")),
                },
              });
            }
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
          const reading = readResult(message, interruptRequested);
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
      // its exit puts any unread prompt back in the Inbox.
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
     * Hands Claude a user message. `later` runs after the running turn (the `queue` mode);
     * `next` goes into it at the next tool boundary (a steer).
     */
    const offer = Effect.fn("ClaudeDriver.offer")(function* (
      text: string,
      priority: "later" | "next",
    ) {
      const operation = priority === "next" ? "steer" : "deliver a prompt";
      if (stopping || (yield* Deferred.isDone(exitDeferred))) {
        return yield* new DriverError({ operation, detail: "claude has exited" });
      }
      const ref = SecureRandom.uuidV4Unsafe() as NonNullable<SDKUserMessage["uuid"]>;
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

    const stop: Effect.Effect<ProcessExit> = Effect.gen(function* () {
      if (yield* Deferred.isDone(exitDeferred)) return yield* exited;
      stopping = true;
      if (inTurn) {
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
      signalGroup(pid, "SIGKILL");
      return yield* exited;
    });
    yield* Effect.addFinalizer(() => stop);

    return {
      pid,
      processStart: started,
      get sessionRef() {
        return currentSession;
      },
      prompt: (text: string) => offer(text, "later"),
      steer: (text: string) => offer(text, "next"),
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
      pendingWork: Clock.currentTimeMillis.pipe(
        Effect.map((now) => backgroundTasks > 0 || (wakeupAt !== undefined && wakeupAt > now)),
      ),
    } satisfies HeadlessProcess;
  }),
});
