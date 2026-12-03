/**
 * The Claude Driver with its Harness played in-process: the Agent SDK's `query()` is
 * `fakeClaudeQuery.ts`, and the session's transcript is a file in a scratch config dir. The
 * Driver contract table runs it, and the Claude-only tests reach the fake SDK through `sdk`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Sessions are real transcript files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { makeClaudeDriver } from "../src/claude/ClaudeDriver.ts";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import type { HeadlessProcess, StartSpec } from "../src/headless/Driver.ts";
import type { ScriptedDriver } from "./driverContract.ts";
import { type FakeCli, type FakeQuery, makeFakeQuery, result } from "./fakeClaudeQuery.ts";
import { tempStateDir } from "./harness.ts";

/** A transcript line that is part of the conversation. */
export const CONVERSATION = '{"type":"user","message":{"role":"user","content":"hi"}}\n';

const TEST_PATH = process.env["PATH"] ?? "";

export const scriptClaude = Effect.gen(function* () {
  const cwd = NodeFS.realpathSync(yield* tempStateDir);
  const env = {
    PATH: TEST_PATH,
    REGENT_THREAD: "thread-1",
    CLAUDE_CONFIG_DIR: NodePath.join(cwd, "claude-config"),
  };
  let current: { readonly fake: FakeQuery; readonly process: HeadlessProcess } | undefined;
  let defaultModel: string | undefined;
  let cli: FakeCli = "exits-on-input-end";
  const latest = () => {
    if (current === undefined) throw new Error("The Claude Driver has not started");
    return current;
  };
  const push = (message: unknown) => Effect.sync(() => latest().fake.push(message));
  /**
   * Waits until Claude has received a message with this uuid: the Harness can only name what it
   * got, so a ref the Driver returned but never sent fails here.
   */
  const heard = (ref: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const { fake } = latest();
      return fake.received.some((message) => message.uuid === ref)
        ? Effect.void
        : Effect.promise(() => fake.untilReceived(fake.received.length + 1)).pipe(
            Effect.andThen(heard(ref)),
          );
    });

  /** Writes the session's transcript, as Claude Code keeps it under the cwd's project folder. */
  const writeTranscript = (sessionRef: string, text: string) =>
    Effect.sync(() => {
      const path = claudeTranscriptPath(env, cwd, sessionRef);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, text);
    });

  const scripted = {
    sessionRef: "33333333-3333-3333-3333-333333333333",
    cwd,
    env,
    /** The fake SDK of the newest start. */
    get sdk(): FakeQuery {
      return latest().fake;
    },
    writeTranscript,
    start: (spec: Partial<StartSpec> = {}) =>
      Effect.gen(function* () {
        const { fake, query } = makeFakeQuery({ cli });
        // The script ends an interrupted turn itself (`endInterruptedTurn`).
        fake.interruptStyle = "ignored";
        const started = yield* makeClaudeDriver({
          query,
          claudePath: "/usr/local/bin/claude-fake",
        }).start({
          threadId: "thread-1",
          cwd,
          model: "claude-opus-5-5",
          permissionMode: "manual",
          sessionRef: undefined,
          mustResume: false,
          launchArgs: [],
          ...spec,
          env: { ...env, ...spec.env },
        });
        current = { fake, process: started };
        // Claude names the model it runs in its init.
        if (defaultModel !== undefined && spec.model === undefined) {
          fake.push({
            type: "system",
            subtype: "init",
            session_id: started.sessionRef,
            model: defaultModel,
          });
        }
        return started;
      }),
    /** How the CLI of the next start stops. */
    fakeCli: (next: FakeCli) =>
      Effect.sync(() => {
        cli = next;
      }),
    seedSession: (sessionRef: string) => writeTranscript(sessionRef, CONVERSATION),
    loseSession: () => Effect.void,
    defaultModel: (model: string) =>
      Effect.sync(() => {
        defaultModel = model;
      }),
    launched: Effect.sync(() => {
      const options = latest().fake.options!;
      return {
        model: options.model,
        resumed: options.resume,
        roleArgs: Object.entries(options.extraArgs ?? {}).flatMap(([flag, value]) =>
          value === null ? [`--${flag}`] : [`--${flag}`, value],
        ),
      };
    }),
    received: (count: number) =>
      Effect.promise(() => latest().fake.untilReceived(count)).pipe(
        Effect.map(() => {
          const messages = latest().fake.received;
          const text = (priority: string) =>
            messages
              .filter((message) => message.priority === priority)
              .map((message) => String(message.message.content));
          return { prompts: text("later"), steers: text("next") };
        }),
      ),
    promptIds: Effect.sync(() => latest().fake.received.map((message) => String(message.uuid))),
    interrupts: Effect.sync(() => latest().fake.interrupts),
    harness: {
      // Any message of the turn opens it; Claude's first is its init.
      beginTurn: push({ type: "assistant", parent_tool_use_id: null, message: { content: [] } }),
      endTurn: (finalText: string, promptRefs: ReadonlyArray<string>) =>
        Effect.forEach(promptRefs, heard).pipe(
          Effect.andThen(push(result({ result: finalText, user_message_uuids: promptRefs }))),
        ),
      endInterruptedTurn: push(
        result({ subtype: "error_during_execution", terminal_reason: "aborted_tools", errors: [] }),
      ),
      readSteer: (ref: string) =>
        heard(ref).pipe(
          Effect.andThen(push({ type: "command_lifecycle", command_uuid: ref, state: "started" })),
        ),
      ask: (question: string) =>
        Effect.promise(() =>
          latest().fake.options!.canUseTool!(
            "AskUserQuestion",
            { questions: [{ question, header: "Q", options: [], multiSelect: false }] },
            {
              signal: new AbortController().signal,
              toolUseID: "toolu_ask",
              requestId: "req-ask",
            },
          ),
        ).pipe(
          Effect.map((answer) =>
            answer !== null && answer.behavior === "deny" ? answer.message : "allowed",
          ),
        ),
      exit: (code: number) => Effect.sync(() => latest().fake.exit(code)),
    },
  } satisfies ScriptedDriver & Record<string, unknown>;
  return scripted;
});
