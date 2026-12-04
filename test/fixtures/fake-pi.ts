#!/usr/bin/env node
/**
 * A stand-in for `pi --mode rpc` as a real process, for the pi transport tests and the daemon's
 * process tests. It speaks pi's JSONL protocol (docs/rpc.md in pi's install) and plays one run
 * per prompt, shaped by the prompt text. The pi driver's own tests script pi in-process
 * (`scriptedPi.ts`).
 * - `hang`, or a prompt whose last line is `hang` (a Message in regent's envelope): a bash tool
 *   call that ends only when aborted. The abort ends it with its own
 *   `tool_execution_end`, and `agent_settled` omits `aborted`, as pi 1.0 does.
 * A prompt with `streamingBehavior: "steer"` during a run is queued (`disposition: "queued"`)
 * until `clear_queue` returns it.
 * - anything else: one bash tool call, then a reply `echo: <prompt>`.
 * argv and every command received are appended to `$FAKE_PI_LOG` as JSON lines.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node script that stands in for pi; it has no Effect runtime.
// @effect-diagnostics globalTimers:off -- A plain Node script that stands in for pi; it has no Effect runtime.
import * as NodeFS from "node:fs";

const argv = process.argv.slice(2);
const sessionIndex = argv.indexOf("--session");
const sessionFile =
  sessionIndex === -1 ? `/fake-pi/sessions/${process.pid}.jsonl` : argv[sessionIndex + 1]!;
const log = (entry: unknown) => {
  if (process.env.FAKE_PI_LOG)
    NodeFS.appendFileSync(process.env.FAKE_PI_LOG, `${JSON.stringify(entry)}\n`);
};
log({ argv, cwd: process.cwd(), thread: process.env.REGENT_THREAD });
/** The model pi runs: `--model`'s `provider/id`, or its own default. */
const modelIndex = argv.indexOf("--model");
const [modelProvider, modelId] = (
  modelIndex === -1 ? "fake/default-model" : argv[modelIndex + 1]!
).split("/");

let streaming = false;
const steering: Array<string> = [];
let onAbort: (() => void) | undefined;
const emit = (record: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify(record)}\n`);
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
const assistant = (text: string, stopReason = "stop") => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason,
});

const run = async (message: string) => {
  streaming = true;
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: { role: "user", content: message } });
  emit({ type: "message_end", message: { role: "user", content: message } });
  if (message === "hang" || message.endsWith("\nhang")) {
    emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
    await new Promise<void>((resolve) => {
      onAbort = resolve;
    });
    onAbort = undefined;
    emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: true });
    const reply = assistant("");
    emit({ type: "message_end", message: reply });
    emit({ type: "turn_end", message: reply, toolResults: [] });
    emit({ type: "agent_end", messages: [] });
    streaming = false;
    emit({ type: "agent_settled" });
    return;
  }
  emit({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "echo hi" },
  });
  await pause();
  emit({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    result: {},
    isError: false,
  });
  const reply = assistant(`echo: ${message}`);
  emit({ type: "message_end", message: reply });
  emit({ type: "turn_end", message: reply, toolResults: [] });
  emit({ type: "agent_end", messages: [] });
  streaming = false;
  emit({ type: "agent_settled", aborted: false });
};

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffered += chunk;
  let newline = buffered.indexOf("\n");
  while (newline !== -1) {
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    newline = buffered.indexOf("\n");
    if (line.length === 0) continue;
    const command = JSON.parse(line) as Record<string, any>;
    log({ command });
    const respond = (data?: unknown) =>
      emit({ type: "response", id: command.id, command: command.type, success: true, data });
    switch (command.type) {
      case "get_state":
        respond({
          model: { provider: modelProvider, id: modelId },
          sessionFile,
          sessionId: "fake",
          isStreaming: streaming,
          isCompacting: false,
          pendingMessageCount: 0,
        });
        break;
      case "prompt":
        if (streaming && command.streamingBehavior === "steer") {
          steering.push(command.message);
          emit({ type: "queue_update", steering: [...steering], followUp: [] });
          respond({ disposition: "queued" });
          break;
        }
        respond({ disposition: "started" });
        void run(command.message);
        break;
      case "clear_queue":
        respond({ steering: steering.splice(0), followUp: [] });
        break;
      case "abort":
        onAbort?.();
        // pi answers an abort once the session is idle.
        setImmediate(() => respond());
        break;
      default:
        emit({
          type: "response",
          id: command.id,
          command: command.type,
          success: false,
          error: "unknown",
        });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
