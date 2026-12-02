#!/usr/bin/env node
/**
 * A scripted stand-in for `pi --mode rpc`, for testing the real pi Driver and RPC transport
 * without a model. It speaks pi's JSONL protocol (docs/rpc.md in pi's install) and plays one
 * run per prompt, shaped by the prompt text:
 * - `follow-up`: the first run settles with a message still pending, then a second run follows.
 * - `abort-me`: the run ends with the assistant `stopReason: "aborted"` and an `agent_settled`
 *   without `aborted`, as pi 1.0 sometimes sends.
 * - `dialog`: an extension asks a `confirm` dialog and the run waits for the answer.
 * - `wait-for-steer`: a bash tool call that ends only once a steer is queued; pi then reads
 *   the steer (a user `message_start`) and replies `echo: <steer>`.
 * - `hang`, or a prompt whose last line is `hang` (a Message in regent's envelope): a bash tool
 *   call that ends only when aborted. The abort ends it with its own
 *   `tool_execution_end`, and `agent_settled` omits `aborted`, as pi 1.0 does.
 * A prompt with `streamingBehavior: "steer"` during a run is queued (`disposition: "queued"`)
 * until the run reads it or `clear_queue` returns it.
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
let pending = 0;
const steering: Array<string> = [];
let onSteer: (() => void) | undefined;
let onAbort: (() => void) | undefined;
const dialogs = new Map<string, (answer: Record<string, unknown>) => void>();
/** Waiters for the next `get_state` answer, so a run can hold a state until the Driver probes it. */
const stateProbed: Array<() => void> = [];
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
  if (message === "wait-for-steer" || message === "hang" || message.endsWith("\nhang")) {
    emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
    const aborted = await new Promise<boolean>((resolve) => {
      onAbort = () => resolve(true);
      if (message === "wait-for-steer") onSteer = () => resolve(false);
    });
    onSteer = undefined;
    onAbort = undefined;
    emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: aborted });
    let reply = assistant("");
    const read = aborted ? undefined : steering.shift();
    if (read !== undefined) {
      emit({ type: "turn_end", message: assistant(""), toolResults: [] });
      emit({ type: "turn_start" });
      emit({
        type: "message_start",
        message: { role: "user", content: [{ type: "text", text: read }] },
      });
      emit({
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: read }] },
      });
      reply = assistant(`echo: ${read}`);
    }
    emit({ type: "message_end", message: reply });
    emit({ type: "turn_end", message: reply, toolResults: [] });
    emit({ type: "agent_end", messages: [] });
    streaming = false;
    emit({ type: "agent_settled" });
    return;
  }
  if (message === "abort-me") {
    const reply = assistant("", "aborted");
    emit({ type: "message_end", message: reply });
    emit({ type: "turn_end", message: reply, toolResults: [] });
    emit({ type: "agent_end", messages: [] });
    streaming = false;
    emit({ type: "agent_settled" });
    return;
  }
  if (message === "dialog") {
    const answer = await new Promise<Record<string, unknown>>((resolve) => {
      dialogs.set("dialog-1", resolve);
      emit({ type: "extension_ui_request", id: "dialog-1", method: "confirm", title: "Sure?" });
    });
    const reply = assistant(`dialog answered: ${JSON.stringify(answer)}`);
    emit({ type: "message_end", message: reply });
    emit({ type: "turn_end", message: reply, toolResults: [] });
    emit({ type: "agent_end", messages: [] });
    streaming = false;
    emit({ type: "agent_settled", aborted: false });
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
  if (message === "follow-up") {
    // Settles with a follow-up still queued, and holds that state until the Driver's get_state
    // probe has seen it busy, so the probe never races the follow-up run however slow it is.
    pending = 1;
    const probed = new Promise<void>((resolve) => stateProbed.push(resolve));
    emit({ type: "agent_end", messages: [] });
    emit({ type: "agent_settled", aborted: false });
    await probed;
    pending = 0;
    emit({ type: "agent_start" });
  }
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
          pendingMessageCount: pending,
        });
        for (const resolve of stateProbed.splice(0)) resolve();
        break;
      case "prompt":
        if (streaming && command.streamingBehavior === "steer") {
          steering.push(command.message);
          emit({ type: "queue_update", steering: [...steering], followUp: [] });
          respond({ disposition: "queued" });
          onSteer?.();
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
      case "extension_ui_response":
        dialogs.get(command.id)?.(command);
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
