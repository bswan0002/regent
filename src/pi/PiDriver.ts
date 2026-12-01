/**
 * The pi Driver: runs `pi --mode rpc` on a Thread's session file and turns its RPC events into
 * Turn ledger events.
 *
 * Follows t3code's pi adapter (`packages/provider-pi/src/server/adapter.ts`, commit 73c1866),
 * MIT, see THIRD_PARTY_NOTICES.md:
 * - A prompt is sent with a `streamingBehavior`, so pi accepts it whether or not a run is
 *   active (`:3630-3645`). regent sends `followUp`, the `queue` Delivery mode; t3code sends
 *   `steer` for both start and steer, and steer arrives in regent with #8.
 * - A turn ends only when a `get_state` probe after `agent_settled` finds pi idle
 *   (`!isStreaming && !isCompacting && pendingMessageCount === 0`), retried up to 3 times
 *   (`:2235-2267,2788-2839`), because `agent_settled` means "won't continue on its own", not
 *   idle (amendment 6 of #1).
 * - The session file is re-read at settle (`:2221-2233`), so a session switch is followed.
 * - Interruption is read from the assistant `stopReason: "aborted"` as well as
 *   `agent_settled.aborted`, which pi sometimes omits (`:1547,3771`; amendment 6).
 * - Extension dialogs are answered `cancelled` so they never hang Headless pi (amendment 9).
 *   Raising an Attention item for them arrives with Attention items (#6).
 * Deviation: t3code's adapter also owns runs, steering, compaction commands, and usage. Those are
 * the Daemon's or out of scope here, so this Driver is the small part that reads pi's stream.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  type HeadlessProcess,
  type ProcessExit,
} from "../headless/Driver.ts";
import { processStart } from "../headless/processIdentity.ts";
import { buildPiRpcLaunch } from "./launch.ts";
import {
  makePiRpcConnection,
  piRecordField,
  piRecordNumber,
  piRecordString,
  type PiRpcRecord,
} from "./rpc.ts";

const SETTLE_PROBE_ATTEMPTS = 3;
const SETTLE_PROBE_TIMEOUT_MS = 2_000;
const START_STATE_TIMEOUT_MS = 30_000;
const TOOL_SUMMARY_MAX_CHARS = 200;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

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

const isIdle = (state: unknown) =>
  piRecordField(state, "isStreaming") !== true &&
  piRecordField(state, "isCompacting") !== true &&
  (piRecordNumber(state, "pendingMessageCount") ?? 0) === 0;

export interface PiDriverOptions {
  /** The pi launcher. Defaults to `pi` on PATH, Ben's normal launcher. */
  readonly command?: string;
}

export const makePiDriver = (options: PiDriverOptions = {}): HeadlessDriver => ({
  start: (spec) =>
    Effect.gen(function* () {
      const connection = yield* makePiRpcConnection({
        command: options.command ?? "pi",
        args: buildPiRpcLaunch({ sessionPath: spec.sessionRef, model: spec.model }),
        cwd: spec.cwd,
        env: spec.env,
      }).pipe(Effect.provide(NodeServices.layer), Effect.mapError(toDriverError("start")));

      const initial = yield* connection
        .request({ type: "get_state" }, START_STATE_TIMEOUT_MS)
        .pipe(Effect.mapError(toDriverError("start")));
      let sessionRef = piRecordString(initial, "sessionFile");
      if (sessionRef === undefined) {
        yield* connection.terminate;
        return yield* new DriverError({
          operation: "start",
          detail: "pi reported no session file. regent cannot run pi with --no-session.",
        });
      }

      const out = yield* Queue.unbounded<DriverEvent, Cause.Done>();
      const emit = (event: DriverEvent) => Queue.offer(out, event);

      let inRun = false;
      let aborted = false;
      let failed = false;
      let finalText: string | undefined;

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
        yield* emit({
          type: "turn-ended",
          outcome: aborted ? "interrupted" : failed ? "failed" : "completed",
          finalText,
        });
      });

      const noteStopReason = (message: unknown) => {
        const stopReason = piRecordString(message, "stopReason");
        if (stopReason === "aborted") aborted = true;
        if (stopReason === "error") failed = true;
      };

      const handle = (record: PiRpcRecord): Effect.Effect<void> =>
        Effect.gen(function* () {
          switch (record["type"]) {
            case "agent_start":
              if (inRun) return;
              inRun = true;
              aborted = false;
              failed = false;
              finalText = undefined;
              return yield* emit({ type: "turn-started" });
            case "message_end": {
              const message = record["message"];
              if (piRecordString(message, "role") !== "assistant") return;
              noteStopReason(message);
              const text = assistantText(message);
              if (text === undefined) return;
              finalText = text;
              return yield* emit({ type: "activity", activity: { kind: "text", text } });
            }
            case "turn_end":
              noteStopReason(record["message"]);
              return;
            case "tool_execution_start":
              return yield* emit({
                type: "activity",
                activity: {
                  kind: "tool-started",
                  tool: piRecordString(record, "toolName") ?? "tool",
                  summary: (JSON.stringify(record["args"] ?? {}) ?? "").slice(
                    0,
                    TOOL_SUMMARY_MAX_CHARS,
                  ),
                },
              });
            case "tool_execution_end":
              return yield* emit({
                type: "activity",
                activity: {
                  kind: "tool-ended",
                  tool: piRecordString(record, "toolName") ?? "tool",
                  isError: record["isError"] === true,
                },
              });
            case "agent_settled":
              if (record["aborted"] === true) aborted = true;
              if (inRun) yield* settle;
              return;
            case "compaction_end":
              // Compaction after a settle keeps pi busy with no later agent_settled.
              if (inRun) yield* settle;
              return;
            case "extension_ui_request": {
              const id = piRecordString(record, "id");
              const method = piRecordString(record, "method");
              if (id === undefined || method === undefined || !DIALOG_METHODS.has(method)) return;
              yield* Effect.logWarning("Cancelled a pi extension dialog in a Headless Thread", {
                threadId: spec.threadId,
                method,
              });
              return yield* connection
                .send({ type: "extension_ui_response", id, cancelled: true })
                .pipe(Effect.ignore);
            }
          }
        });

      // Runs until the transport goes down, then ends the event stream.
      yield* Effect.gen(function* () {
        while (true) yield* handle(yield* Queue.take(connection.events));
      }).pipe(Effect.ignore, Effect.ensuring(Queue.end(out)), Effect.forkScoped);

      const exited: Effect.Effect<ProcessExit> = connection.exited.pipe(
        Effect.map((code) => ({ code, detail: `pi exited with code ${code}` })),
        Effect.catch((error) => Effect.succeed({ code: undefined, detail: error.message })),
      );

      // The watchdog shell exec'd pi, so the pid and its start time are pi's. Without a start
      // time the Lease could not tell this pi from a later process that reuses its pid.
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
        prompt: (text) =>
          connection.request({ type: "prompt", message: text, streamingBehavior: "followUp" }).pipe(
            Effect.map((data) => {
              const disposition = piRecordString(data, "disposition");
              return {
                disposition:
                  disposition === "handled"
                    ? "handled"
                    : disposition === "queued"
                      ? "queued"
                      : "started",
              } as const;
            }),
            Effect.mapError(toDriverError("deliver a prompt")),
          ),
        events: Stream.fromQueue(out),
        exited,
        stop: connection.terminate.pipe(Effect.andThen(exited)),
      } satisfies HeadlessProcess;
    }),
});
