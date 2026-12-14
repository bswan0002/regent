/**
 * The pi driver: runs `pi --mode rpc` on a Thread's session file and turns its RPC events into
 * Turn ledger events.
 *
 * Follows t3code's pi adapter (`packages/provider-pi/src/server/adapter.ts`, commit 73c1866),
 * MIT, see THIRD_PARTY_NOTICES.md:
 * - A prompt is sent with a `streamingBehavior`, so pi accepts it whether or not a run is
 *   active (`:3630-3645`). regent sends `followUp` for the `queue` delivery mode and `steer` for
 *   `steer`; t3code sends `steer` for both start and steer.
 * - A steer pi answers `queued` is pending until pi echoes it as a user `message_start`
 *   (`:2366-2370,2716-2720`).
 * - Interrupt runs `clear_queue` before `abort` (`:1801-1827,3760-3809`; amendment 6), so pi
 *   never starts a queued steer once the abort lands. What it cleared was never read, and is
 *   reported `input-dropped`. A turn regent aborted ends `interrupted` whatever `agent_settled`
 *   says, as t3code's `turn.interrupted` does (`:2103`).
 * - A turn ends only when a `get_state` probe after `agent_settled` finds pi idle
 *   (`!isStreaming && !isCompacting && pendingMessageCount === 0`), retried up to 3 times
 *   (`:2235-2267,2788-2839`), because `agent_settled` means "won't continue on its own", not
 *   idle (amendment 6 of #1).
 * - Stream only assistant text from message_update (`:2383-2398`). Complete all text blocks
 *   together at message_end, the same unit pi and regent use for the final reply.
 * - The session file is re-read at settle (`:2221-2233`), so a session switch is followed.
 * - A session with turns whose file is missing or empty is lost (#14): `pi --session` would
 *   start a new, empty session there. t3code checks Claude transcripts this way
 *   (`ClaudeAdapterV2.ts:15529-15564`) and has no pi counterpart.
 * - Interruption is read from the assistant `stopReason: "aborted"` as well as
 *   `agent_settled.aborted`, which pi sometimes omits (`:1547,3771`; amendment 6).
 * - Extension dialogs are answered `cancelled` so they never hang headless pi (amendment 9),
 *   and reported, so the daemon raises an attention item for each.
 * Deviations:
 * - t3code's adapter also owns runs, compaction commands, and usage. Those are the daemon's or
 *   out of scope here, so this driver is the small part that reads pi's stream.
 * - t3code takes a run's first failed reply as the turn's failure, and clears it when pi's
 *   retry or compaction succeeds (`:2427,2497,2543-2560`). regent takes the run's last reply,
 *   which covers both, and also a follow-up that succeeds after a failure pi did not retry.
 *   Its `errorMessage` is classed by `failure.ts` (#423).
 * - t3code matches an echoed steer to the oldest unread one (`:2367`); regent matches it by the
 *   evidence in `./inputs.ts`, so the turn's own prompt, echoed late, is never taken for a steer.
 * - During compaction t3code terminates pi instead of aborting (`:3770-3800`). regent aborts;
 *   if pi does not acknowledge, the Supervisor's acknowledgement timeout kills it.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous check that a session file is there to resume.
import * as NodeFS from "node:fs";
import type * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  type HeadlessProcess,
  InputRefused,
  type LiveSettings,
  notLive,
  type ProcessExit,
  type PromptInput,
  SessionLost,
} from "../headless/Driver.ts";
import { processStart } from "../headless/processIdentity.ts";
import { piFailure } from "./failure.ts";
import { makePiInputs } from "./inputs.ts";
import { buildPiRpcLaunch, PI_ADAPTER_EXTENSION } from "./launch.ts";
import { piDefaultThinking } from "./sessionFile.ts";
import { piInputId, skillCommand } from "./skill.ts";
import {
  makePiRpcConnection,
  piRecordField,
  piRecordNumber,
  piRecordString,
  type PiRpcConnection,
  type PiRpcError,
  type PiRpcRecord,
  type PiRpcSpawnOptions,
} from "./rpc.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const SETTLE_PROBE_ATTEMPTS = 3;
const SETTLE_PROBE_TIMEOUT_MS = 2_000;
const START_STATE_TIMEOUT_MS = 30_000;
const CLEAR_QUEUE_TIMEOUT_MS = 2_000;
const COMMANDS_TIMEOUT_MS = 10_000;
const SET_THINKING_TIMEOUT_MS = 10_000;
/** Long: the Supervisor's acknowledgement timeout decides when pi has taken too long. */
const ABORT_TIMEOUT_MS = 120_000;
const TOOL_SUMMARY_MAX_CHARS = 200;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

/** An extension's question that holds pi up, and the answer that cancels it. */
export const blockingDialog = (record: PiRpcRecord) => {
  const id = piRecordString(record, "id");
  const method = piRecordString(record, "method");
  return record["type"] !== "extension_ui_request" ||
    id === undefined ||
    method === undefined ||
    !DIALOG_METHODS.has(method)
    ? undefined
    : { method, cancel: { type: "extension_ui_response", id, cancelled: true } };
};

const toDriverError = (operation: string) => (cause: { readonly message: string }) =>
  new DriverError({ operation, detail: cause.message });

const assistantText = (message: unknown): string | undefined => {
  const content = piRecordField(message, "content");
  if (typeof content === "string") return content.length > 0 ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((block) => piRecordString(block, "type") === "text")
    .map((block) => piRecordString(block, "text") ?? "")
    .join("");
  return text.length > 0 ? text : undefined;
};

/** A user message's text, as pi echoes it. */
const userText = (message: unknown): string | undefined => {
  const content = piRecordField(message, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .filter((block) => piRecordString(block, "type") === "text")
    .map((block) => piRecordString(block, "text") ?? "")
    .join("");
};

const disposition = (data: unknown): "handled" | "queued" | "started" => {
  const value = piRecordString(data, "disposition");
  return value === "handled" ? "handled" : value === "queued" ? "queued" : "started";
};

const isIdle = (state: unknown) =>
  piRecordField(state, "isStreaming") !== true &&
  piRecordField(state, "isCompacting") !== true &&
  (piRecordNumber(state, "pendingMessageCount") ?? 0) === 0;

export type PiConnect = (
  options: PiRpcSpawnOptions,
) => Effect.Effect<PiRpcConnection, PiRpcError, Scope.Scope>;

export interface PiDriverOptions {
  /** The pi launcher. Defaults to `pi` on PATH, the user's normal launcher. */
  readonly command?: string;
  /** The adapter extension. Defaults to the repo's. */
  readonly extensionPath?: string;
  /** Opens pi's RPC connection. Defaults to spawning pi; tests pass a scripted connection. */
  readonly connect?: PiConnect;
}

export const makePiDriver = (options: PiDriverOptions = {}): HeadlessDriver => ({
  start: Effect.fn("PiDriver.start")(function* (spec) {
    if (spec.sessionRef !== undefined && spec.mustResume) {
      const file = spec.sessionRef;
      const stat = yield* Effect.sync(() => {
        try {
          return NodeFS.statSync(file);
        } catch {
          return undefined;
        }
      });
      if (stat === undefined || stat.size === 0) {
        return yield* new SessionLost({
          sessionRef: file,
          detail: stat === undefined ? "its session file is missing" : "its session file is empty",
          ...(stat === undefined ? {} : { modifiedAt: stat.mtimeMs }),
        });
      }
    }
    const connect: PiConnect = options.connect ?? makePiRpcConnection;
    const connection = yield* connect({
      command: options.command ?? "pi",
      args: buildPiRpcLaunch({
        sessionPath: spec.sessionRef,
        model: spec.model,
        effort: spec.effort,
        launchArgs: spec.launchArgs,
        extensionPath: options.extensionPath ?? PI_ADAPTER_EXTENSION,
      }),
      cwd: spec.cwd,
      env: spec.env,
    }).pipe(Effect.mapError(toDriverError("start")));

    const initial = yield* connection
      .request({ type: "get_state" }, START_STATE_TIMEOUT_MS)
      .pipe(Effect.mapError(toDriverError("start")));
    let sessionRef = piRecordString(initial, "sessionFile");
    if (sessionRef === undefined) {
      yield* connection.terminate;
      return yield* new DriverError({
        operation: "start",
        detail: "pi reported no session file. Regent cannot run pi with --no-session.",
      });
    }

    const out = yield* Queue.unbounded<DriverEvent, Cause.Done>();
    const emit = (event: DriverEvent) => Queue.offer(out, event);
    // pi's `--model` takes `provider/id`, so the Thread records it that way (#245).
    const modelOf = (state: unknown): string | undefined => {
      const model = piRecordField(state, "model");
      const provider = piRecordString(model, "provider");
      const id = piRecordString(model, "id");
      return provider === undefined || id === undefined ? undefined : `${provider}/${id}`;
    };
    const reported = modelOf(initial);
    if (reported !== undefined) yield* emit({ type: "model-reported", model: reported });
    const runningModel = (timeout: number) =>
      connection
        .request({ type: "get_state" }, timeout)
        .pipe(Effect.map(modelOf), Effect.mapError(toDriverError("read pi's model")));

    let inRun = false;
    let aborted = false;
    /** regent sent `abort` for the running turn. */
    let abortRequested = false;
    /** What regent gave pi and pi has not echoed yet. */
    const inputs = makePiInputs();
    /** The run's last reply failed, with this `errorMessage`, if pi gave one. */
    let failure: { readonly errorMessage: string | undefined } | undefined;
    let finalText: string | undefined;
    // pi streams separate content blocks but snapshots all the text in one assistant message.
    let assistantNumber = 0;
    let textId: string | undefined;

    const settle = Effect.gen(function* () {
      for (let attempt = 1; attempt <= SETTLE_PROBE_ATTEMPTS; attempt++) {
        const probed = yield* Effect.result(
          connection.request({ type: "get_state" }, SETTLE_PROBE_TIMEOUT_MS),
        );
        if (probed._tag === "Failure") continue;
        if (!isIdle(probed.success)) return;
        const file = piRecordString(probed.success, "sessionFile");
        if (file !== undefined && file !== sessionRef) {
          sessionRef = file;
          yield* emit({ type: "session-changed", sessionRef: file });
        }
        break;
      }
      // Idle, or pi stopped answering probes: either way the turn is over.
      inRun = false;
      const outcome = aborted || abortRequested ? "interrupted" : failure ? "failed" : "completed";
      abortRequested = false;
      yield* emit({
        type: "turn-ended",
        outcome,
        finalText,
        ...(outcome === "failed" ? { failure: piFailure(failure?.errorMessage) } : {}),
      });
    });

    const noteStopReason = (message: unknown) => {
      const stopReason = piRecordString(message, "stopReason");
      if (stopReason === undefined) return;
      if (stopReason === "aborted") aborted = true;
      failure =
        stopReason === "error"
          ? { errorMessage: piRecordString(message, "errorMessage") }
          : undefined;
    };

    /**
     * The skills pi can expand, with their files: it passes one it lacks to the model as bare text.
     * Undefined when pi does not say.
     */
    const listedSkills = Effect.suspend(() =>
      connection.request({ type: "get_commands" }, COMMANDS_TIMEOUT_MS),
    ).pipe(
      Effect.map((data) => {
        const commands = piRecordField(data, "commands");
        if (!Array.isArray(commands)) return undefined;
        return new Map(
          commands.flatMap((command): ReadonlyArray<readonly [string, string | undefined]> => {
            const name = piRecordString(command, "name");
            // A prompt template can have such a name too.
            return piRecordString(command, "source") === "skill" &&
              name?.startsWith("skill:") === true
              ? [
                  [
                    name.slice("skill:".length),
                    piRecordString(piRecordField(command, "sourceInfo"), "path"),
                  ],
                ]
              : [];
          }),
        );
      }),
      Effect.orElseSucceed(() => undefined),
    );

    /**
     * What to write for a prompt with selected skills: pi's own command, which pi expands
     * (`./skill.ts`), for the one skill that opens it. pi expands no other, and does not tell the
     * model of a skill that only a user may start, so the text gives their files (#904). A command's
     * name ends at its first space, so a skill with a space in its name has none.
     */
    const textFor = ({ text, skill, skills }: PromptInput) =>
      skills === undefined && skill === undefined
        ? Effect.succeed(text)
        : listedSkills.pipe(
            Effect.map((listed) => {
              if (
                skill !== undefined &&
                listed?.has(skill.name) === true &&
                !/\s/.test(skill.name)
              ) {
                return skillCommand(skill.name, skill.args);
              }
              if (skills === undefined || listed === undefined) return text;
              const files = new Map<string, string>();
              for (const [name, file] of listed) if (file !== undefined) files.set(name, file);
              return skills.write({ files });
            }),
          );

    /**
     * Hands pi a prompt after the running run (`followUp`, the `queue` mode) or into it
     * (`steer`). The send is recorded just before the request goes onto the RPC queue (#412). A
     * `success:false` reply is a refusal; a timeout or a lost transport leaves the prompt's fate
     * unknown.
     * Registered before the request: pi can echo a steer before its reply is read.
     */
    const offer = (input: PromptInput, streamingBehavior: "followUp" | "steer") => {
      const { deliveryId, handOver } = input;
      const ref = SecureRandom.uuidV4Unsafe();
      const queue = streamingBehavior === "steer" ? "steering" : "followUp";
      return Effect.gen(function* () {
        const text = yield* textFor(input);
        yield* handOver(text);
        const held = yield* inputs.write({ ref, deliveryId, text, queue });
        const data = yield* connection
          .request({ type: "prompt", message: text, streamingBehavior })
          .pipe(
            Effect.tapError((error) =>
              error._tag === "PiRpcRefusedError" ? held.refused : Effect.void,
            ),
            Effect.mapError((error) => {
              const operation = streamingBehavior === "steer" ? "steer" : "deliver a prompt";
              return error._tag === "PiRpcRefusedError"
                ? new InputRefused({ operation, detail: error.detail })
                : toDriverError(operation)(error);
            }),
          );
        const accepted = disposition(data);
        yield* held.answered(accepted);
        return { disposition: accepted, ref };
      });
    };

    const handle: (record: PiRpcRecord) => Effect.Effect<void> = Effect.fn("PiDriver.handle")(
      function* (record) {
        switch (record["type"]) {
          case "agent_start":
            if (inRun) return;
            inRun = true;
            textId = undefined;
            aborted = false;
            failure = undefined;
            finalText = undefined;
            return yield* emit({ type: "turn-started" });
          case "message_start": {
            const message = record["message"];
            const role = piRecordString(message, "role");
            if (role === "assistant") textId = undefined;
            if (role !== "user") return;
            const text = userText(message);
            if (text === undefined) return;
            const created = piRecordNumber(message, "timestamp");
            const echo = inputs.echoed(text, created);
            if (echo === undefined) return;
            const { input, reading } = echo;
            const inputId = piInputId(created);
            if (inputId !== undefined || reading.skillLoaded !== undefined) {
              yield* emit({
                type: "input-evidence",
                deliveryId: input.deliveryId,
                ...(inputId === undefined ? {} : { inputId }),
                ...reading,
              });
            }
            if (input.queue === "steering" && input.opener !== true) {
              yield* emit({ type: "steer-read", ref: input.ref });
            }
            return;
          }
          case "message_update": {
            const update = record["assistantMessageEvent"];
            if (!inRun || piRecordString(update, "type") !== "text_delta") return;
            const role = piRecordString(record["message"], "role");
            if (role !== undefined && role !== "assistant") return;
            const text = piRecordString(update, "delta");
            if (!text) return;
            textId ??= `pi:${++assistantNumber}`;
            return yield* emit({ type: "text-delta", textId, text });
          }
          case "message_end": {
            const message = record["message"];
            if (piRecordString(message, "role") !== "assistant") return;
            noteStopReason(message);
            const completed = textId;
            textId = undefined;
            const text = assistantText(message);
            if (text === undefined) return;
            finalText = text;
            return yield* emit({
              type: "activity",
              activity: {
                kind: "text",
                text,
                ...(completed === undefined ? {} : { textId: completed }),
              },
            });
          }
          case "turn_end":
            noteStopReason(record["message"]);
            return;
          case "tool_execution_start": {
            const toolId = piRecordString(record, "toolCallId");
            const args = yield* encodeJson(record["args"] ?? {}).pipe(
              Effect.orElseSucceed(() => ""),
            );
            return yield* emit({
              type: "activity",
              activity: {
                kind: "tool-started",
                ...(toolId === undefined ? {} : { toolId }),
                tool: piRecordString(record, "toolName") ?? "tool",
                summary: args.slice(0, TOOL_SUMMARY_MAX_CHARS),
              },
            });
          }
          case "tool_execution_end": {
            const toolId = piRecordString(record, "toolCallId");
            return yield* emit({
              type: "activity",
              activity: {
                kind: "tool-ended",
                ...(toolId === undefined ? {} : { toolId }),
                tool: piRecordString(record, "toolName") ?? "tool",
                isError: record["isError"] === true,
              },
            });
          }
          case "agent_settled":
            if (record["aborted"] === true) aborted = true;
            if (inRun) yield* settle;
            return;
          case "compaction_end":
            // Compaction after a settle keeps pi busy with no later agent_settled.
            if (inRun) yield* settle;
            return;
          case "extension_ui_request": {
            const dialog = blockingDialog(record);
            if (dialog === undefined) return;
            const { method, cancel } = dialog;
            yield* Effect.logWarning("Cancelled a pi extension dialog in a headless Thread", {
              threadId: spec.threadId,
              method,
            });
            yield* connection.send(cancel).pipe(Effect.ignore);
            return yield* emit({
              type: "dialog-cancelled",
              method,
              title: piRecordString(record, "title") ?? "",
            });
          }
        }
      },
    );

    // Runs until the transport goes down, then ends the event stream.
    yield* Effect.gen(function* () {
      while (true) yield* handle(yield* Queue.take(connection.events));
    }).pipe(Effect.ignore, Effect.ensuring(Queue.end(out)), Effect.forkScoped);

    const exited: Effect.Effect<ProcessExit> = connection.exited.pipe(
      Effect.map((code) => ({ code, detail: `pi exited with code ${code}` })),
      Effect.catch((error) => Effect.succeed({ code: undefined, detail: error.message })),
    );

    // The watcher's shell exec'd pi, so the pid and its start time are pi's. Without a start
    // time the lease could not tell this pi from a later process that reuses its pid.
    const started = processStart(connection.pid);
    if (started === undefined) {
      yield* connection.terminate;
      return yield* new DriverError({
        operation: "start",
        detail: `could not read the start time of pi (pid ${connection.pid})`,
      });
    }

    return {
      pid: connection.pid,
      processStart: started,
      get sessionRef() {
        return sessionRef!;
      },
      prompt: (input) => offer(input, "followUp"),
      steer: (input) => offer(input, "steer"),
      interrupt: Effect.gen(function* () {
        abortRequested = true;
        // pi before 0.84.4 rejects clear_queue; then the abort alone still stops the turn.
        const dropped = inputs.clearing();
        const cleared = yield* connection
          .request({ type: "clear_queue" }, CLEAR_QUEUE_TIMEOUT_MS)
          .pipe(Effect.orElseSucceed(() => undefined));
        for (const queue of ["steering", "followUp"] as const) {
          const texts = piRecordField(cleared, queue);
          if (!Array.isArray(texts)) continue;
          const held = texts.filter((text): text is string => typeof text === "string");
          for (const { ref } of dropped(queue, held)) yield* emit({ type: "input-dropped", ref });
        }
        yield* connection
          .request({ type: "abort" }, ABORT_TIMEOUT_MS)
          .pipe(Effect.mapError(toDriverError("interrupt")));
        // The abort answers once pi is idle; an abort that found no run must not mark the next.
        if (!inRun) abortRequested = false;
      }),
      // An effort through `set_thinking_level` (#808), as t3code's adapter changes it
      // (`adapter.ts:3387`, commit 73c1866). pi has no RPC that clears a level, and a resume
      // without `--thinking` keeps the session's, so a clear sets the level pi gives a new session
      // on the running model. A new model needs `--model`, so it restarts pi when idle.
      applySettings: Effect.fn("applySettings")(function* (settings: LiveSettings) {
        const problem = notLive(settings, ["effort", "clearEffort"]);
        if (problem !== undefined) return yield* problem;
        if (settings.effort === undefined) return;
        const level =
          settings.effort ?? piDefaultThinking(spec, yield* runningModel(SET_THINKING_TIMEOUT_MS));
        yield* connection
          .request({ type: "set_thinking_level", level }, SET_THINKING_TIMEOUT_MS)
          .pipe(Effect.mapError(toDriverError("set the thinking level")));
      }),
      events: Stream.fromQueue(out),
      exited,
      stop: connection.terminate.pipe(Effect.andThen(exited)),
    } satisfies HeadlessProcess;
  }),
});
