/**
 * Plays a Claude Code session against a test daemon: the adapter plugin's real hook script, run
 * as Claude Code runs it, and its real channel server, spoken to by a real MCP client that
 * records the channel notifications Claude Code would read.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real hook script and channel server as processes, and writes transcripts as Claude Code does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { runHookScript } from "./hookScript.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const CHANNEL_SERVER = NodePath.resolve(import.meta.dirname, "../src/adapters/claude/main.ts");

const baseEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};

/** Runs the plugin's hook script as Claude Code would, with `env` as the session's env. */
const runHook = (
  event: string,
  input: Record<string, unknown>,
  env: Readonly<Record<string, string>>,
): Effect.Effect<number> =>
  runHookScript(event, encodeJson(input), { ...baseEnv(), ...env }).pipe(
    Effect.map(({ code, stdout }) => {
      if (stdout !== "") throw new Error(`the hook wrote to stdout: ${stdout}`);
      return code;
    }),
  );

export interface ChannelPush {
  readonly content: string;
  readonly meta: Record<string, string>;
}

/** The prompt Claude Code makes of a channel push: its source is the plugin's server name. */
export const channelPrompt = (push: ChannelPush) =>
  `<channel source="plugin:regent:regent"${Object.entries(push.meta)
    .map(([key, value]) => ` ${key}="${value}"`)
    .join("")}>\n${push.content}\n</channel>`;

/**
 * A Claude Code session: its hooks, its transcript (written by the test, as Claude Code writes
 * it), and optionally its channel server.
 */
export const claudeSession = (options: {
  /** The session's env, as the launcher gave it. */
  readonly env: Readonly<Record<string, string>>;
  readonly sessionId: string;
  /** Where the transcript goes. */
  readonly dir: string;
}) => {
  let sessionId = options.sessionId;
  const transcriptPath = () =>
    NodePath.join(options.dir, `${sessionId.replace(/[^A-Za-z0-9-]/g, "_")}.jsonl`);
  const write = (row: Record<string, unknown>) =>
    NodeFS.appendFileSync(transcriptPath(), `${encodeJson({ sessionId, ...row })}\n`);
  const fire = (event: string, input: Record<string, unknown> = {}) =>
    runHook(
      event,
      {
        session_id: sessionId,
        transcript_path: transcriptPath(),
        hook_event_name: event,
        ...input,
      },
      options.env,
    );
  return {
    get sessionId() {
      return sessionId;
    },
    transcriptPath,
    fire,
    /**
     * A prompt starts a turn. `origin` is the transcript row's `turnOrigin`, written after the
     * hook, as Claude Code writes it; undefined writes no row.
     */
    prompt: (promptId: string, prompt: string, origin: string | undefined = "human") =>
      fire("UserPromptSubmit", { prompt_id: promptId, prompt }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (origin !== undefined) {
              write({
                type: "user",
                promptId,
                turnOrigin: origin,
                message: { role: "user", content: prompt },
              });
            }
          }),
        ),
      ),
    /**
     * A prompt typed while Stop hooks run: Claude Code queues it, then starts its turn without a
     * `UserPromptSubmit` (#58). Only its transcript row records it.
     */
    queued: (promptId: string, prompt: string, origin = "human") =>
      Effect.sync(() =>
        write({
          type: "user",
          promptId,
          turnOrigin: origin,
          message: { role: "user", content: prompt },
        }),
      ),
    /**
     * A prompt Claude Code took into the running turn at a tool boundary, such as a channel push
     * that arrived mid-turn: a `queued_command` attachment, and no `UserPromptSubmit` (#553).
     */
    absorbed: (prompt: string) =>
      Effect.sync(() =>
        write({ type: "attachment", attachment: { type: "queued_command", prompt } }),
      ),
    stop: (promptId: string, text: string) =>
      Effect.sync(() =>
        write({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text }] },
        }),
      ).pipe(
        Effect.andThen(
          fire("Stop", {
            prompt_id: promptId,
            last_assistant_message: text,
            stop_hook_active: false,
            background_tasks: [],
          }),
        ),
      ),
    /**
     * The turn's last text, then its Stop hook, without the turn-end rows (`turnEndRows`): a
     * Stop that fires while no daemon listens finds no socket, and gives up (#560).
     */
    stopHook: (promptId: string, text: string) =>
      Effect.sync(() =>
        write({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text }] },
        }),
      ).pipe(
        Effect.andThen(
          fire("Stop", {
            prompt_id: promptId,
            last_assistant_message: text,
            stop_hook_active: false,
            background_tasks: [],
          }),
        ),
        Effect.asVoid,
      ),
    /** The rows Claude Code writes once a turn's Stop hooks have run (seen on 2.1.337, #560). */
    turnEndRows: Effect.sync(() => {
      write({ type: "system", subtype: "stop_hook_summary", hookCount: 1 });
      write({ type: "system", subtype: "turn_duration", durationMs: 1_000 });
    }),
    /**
     * The user interrupted the turn on Claude Code 2.1.335 or later: Esc (`stop`) writes Claude's
     * marker, and any interrupt fires `Interrupt` with the turn's prompt id (#494).
     */
    interrupt: (promptId: string, reason: "stop" | "permission_denied" = "stop") =>
      Effect.sync(() => {
        if (reason === "stop") {
          write({
            type: "user",
            promptId,
            message: {
              role: "user",
              content: [{ type: "text", text: "[Request interrupted by user]" }],
            },
          });
        }
      }).pipe(
        Effect.andThen(
          fire("Interrupt", { prompt_id: promptId, source: "user", reason, via: "terminal" }),
        ),
      ),
    /**
     * The user pressed Esc on Claude Code before 2.1.335: Claude writes its marker, and fires no
     * hook (turn spike 3a).
     */
    escape: (promptId: string) =>
      Effect.sync(() =>
        write({
          type: "user",
          promptId,
          message: {
            role: "user",
            content: [{ type: "text", text: "[Request interrupted by user]" }],
          },
        }),
      ),
    /** The TUI is closing: `SessionEnd` with the turn's prompt id, if one is running. */
    end: (reason = "other", promptId?: string) =>
      fire("SessionEnd", { reason, ...(promptId === undefined ? {} : { prompt_id: promptId }) }),
    /**
     * `/clear`: the session ends, and a new one starts under the same process. Claude Code writes
     * the new session's transcript at once, with the `/clear` command and no turn (2.1.337, #744).
     */
    clear: (newSessionId: string) =>
      Effect.gen(function* () {
        yield* fire("SessionEnd", { reason: "clear" });
        sessionId = newSessionId;
        write({
          type: "user",
          isMeta: true,
          message: {
            role: "user",
            content:
              "<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>",
          },
        });
        write({
          type: "user",
          message: {
            role: "user",
            content:
              "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>",
          },
        });
        yield* fire("SessionStart", { source: "clear" });
      }),
  };
};

/**
 * The channel server Claude Code starts for the session, spoken to by a real MCP client that
 * records each channel push. Closed with the scope.
 */
export const startChannel = (env: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [CHANNEL_SERVER],
        env: { ...baseEnv(), ...env },
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const pushes: Array<ChannelPush> = [];
      const client = new Client({ name: "claude-code-test", version: "0" });
      client.fallbackNotificationHandler = async (notification) => {
        if (notification.method === "notifications/claude/channel") {
          pushes.push(notification.params as unknown as ChannelPush);
        }
      };
      await client.connect(transport);
      return { client, pushes, stderr: () => stderr };
    }),
    ({ client }) => Effect.promise(() => client.close()),
  );
