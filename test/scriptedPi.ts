/**
 * The pi driver with pi played in-process: its RPC connection (`PiConnect`) is a scripted one
 * that answers the driver's requests as `pi --mode rpc` does and lets the test write pi's
 * records. The driver contract table runs it, and the pi-only tests reach the connection through
 * `pi`. Only the transport tests spawn `fixtures/fake-pi.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Sessions are real files, which the driver stats.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import type { StartSpec } from "../src/headless/Driver.ts";
import { type PiConnect, makePiDriver } from "../src/pi/PiDriver.ts";
import {
  type PiRpcConnection,
  PiRpcError,
  PiRpcRefusedError,
  PiRpcTimeoutError,
  type PiRpcRecord,
  type PiRpcSpawnOptions,
} from "../src/pi/rpc.ts";
import type { Launched, ScriptedDriver } from "./driverContract.ts";
import { tempStateDir } from "./harness.ts";

/** What `get_state` reports, as the test sets it. */
export interface PiState {
  isStreaming: boolean;
  /** What pi writes as an abort ends its run. It answers the abort only after, once idle. */
  abortedRun: ReadonlyArray<PiRpcRecord>;
  isCompacting: boolean;
  /** Messages pi holds besides its queue (the queue's own count is added). */
  pendingMessageCount: number;
  sessionFile: string | undefined;
  /** `provider/id`, or none. */
  model: string | undefined;
}

/** A user message as pi 1.10 creates it when it takes a prompt, echoes it, and saves it. */
interface PiUserMessage {
  readonly role: "user";
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  /** Epoch ms. A pi that gives none is scripted with `undated`. */
  readonly timestamp?: number;
}

/** What pi 1.10 makes of `/skill:name args`: the skill's file in a block, then the arguments. */
export const expandedSkill = (name: string, body: string, args: string) =>
  `<skill name="${name}" location="/skills/${name}/SKILL.md">\nReferences are relative to /skills/${name}.\n\n${body}\n</skill>${args === "" ? "" : `\n\n${args}`}`;

/** One scripted `pi --mode rpc` connection: pi's side of it, played by the test. */
export interface ScriptedPi {
  /** How the driver launched pi. */
  readonly launch: PiRpcSpawnOptions;
  readonly state: PiState;
  /** Prompts pi started a run on, not yet echoed as the run's user message. */
  readonly started: Array<PiUserMessage>;
  /** Steers and follow-ups pi holds unread, oldest first, as `clear_queue` returns them. */
  readonly queue: {
    readonly steering: Array<PiUserMessage>;
    readonly followUp: Array<PiUserMessage>;
  };
  /** The skills pi knows, by name, with each one's instructions. */
  readonly skills: Map<string, string>;
  /** Its messages carry no creation time. */
  undated: boolean;
  /** pi takes its oldest message of a kind into the run, and echoes it. */
  readonly take: (from: "started" | "steering" | "followUp") => Effect.Effect<void>;
  /** Every command the driver sent, in order, without its request id. */
  readonly commands: Array<PiRpcRecord>;
  /** Takes the driver's commands in order until one of this type, and returns it. */
  readonly next: (type: string) => Effect.Effect<PiRpcRecord>;
  /** pi writes a record to its stdout. */
  readonly write: (...records: ReadonlyArray<PiRpcRecord>) => Effect.Effect<void>;
  /** pi exits by itself with this code. */
  readonly exit: (code: number) => Effect.Effect<void>;
  /** The transport is down: pi exited or was stopped. */
  readonly stopped: boolean;
  /** Drops the commands `next` has not taken, so it takes only what the driver sends later. */
  readonly forget: Effect.Effect<void>;
  /**
   * How pi answers its next `prompt`: `refused` is `success:false`; `withheld` is never, so the
   * request times out, as the real transport's does, unless the transport goes down first.
   */
  nextPrompt: "refused" | "withheld" | undefined;
}

/** How the run's last reply ended. */
interface ReplyEnd {
  readonly stopReason?: string;
  readonly errorMessage?: string;
  /** `agent_end`'s answer to whether pi will retry the reply. */
  readonly willRetry?: boolean;
}

/** The records pi writes as a run ends and it settles, its last reply carrying `text`. */
export const settled = (
  text: string,
  options: ReplyEnd & { readonly aborted?: boolean } = {},
): ReadonlyArray<PiRpcRecord> => [
  ...replyEnded(text, options),
  {
    type: "agent_settled",
    ...(options.aborted === undefined ? {} : { aborted: options.aborted }),
  },
];

/** The records pi writes as a run's reply ends, before pi settles, retries, or goes on. */
export const replyEnded = (text: string, options: ReplyEnd = {}): ReadonlyArray<PiRpcRecord> => {
  const reply = {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: options.stopReason ?? "stop",
    ...(options.errorMessage === undefined ? {} : { errorMessage: options.errorMessage }),
  };
  return [
    { type: "message_end", message: reply },
    { type: "turn_end", message: reply, toolResults: [] },
    {
      type: "agent_end",
      messages: [reply],
      ...(options.willRetry === undefined ? {} : { willRetry: options.willRetry }),
    },
  ];
};

/**
 * The records pi writes as a reply fails with `errorMessage` and pi schedules a retry, within
 * the same run: no `agent_settled`, and the retry's `agent_start` is the test's to write.
 */
export const retried = (
  errorMessage: string,
  options: { readonly willRetry?: boolean } = {},
): ReadonlyArray<PiRpcRecord> => [
  ...replyEnded("", { stopReason: "error", errorMessage, willRetry: options.willRetry ?? true }),
  { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage },
];

/**
 * A scripted connection for one launch. It answers `get_state`, `prompt`, `clear_queue`, and
 * `abort` as pi does; a run starts only when the test writes `agent_start`.
 */
const makeScriptedPi = (
  launch: PiRpcSpawnOptions,
  state: PiState,
): Effect.Effect<
  { readonly pi: ScriptedPi; readonly connection: PiRpcConnection },
  never,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
    const sent = yield* Queue.unbounded<PiRpcRecord, Cause.Done>();
    const exited = yield* Deferred.make<number, PiRpcError>();
    const queue = { steering: [] as Array<PiUserMessage>, followUp: [] as Array<PiUserMessage> };
    const skills = new Map<string, string>();
    /** pi's `_expandSkillCommand`. */
    const expand = (text: string) => {
      const [, name = "", args = ""] = /^\/skill:([^ ]*)(?: ([\s\S]*))?$/.exec(text) ?? [];
      const body = skills.get(name);
      return body === undefined ? text : expandedSkill(name, body, args.trim());
    };
    const texts = (held: Array<PiUserMessage>) =>
      held.splice(0).map((message) => message.content[0]!.text);
    const commands: Array<PiRpcRecord> = [];
    const started: Array<PiUserMessage> = [];
    let down: PiRpcError | undefined;
    const wentDown = yield* Deferred.make<never, PiRpcError>();

    /** The transport goes down: the driver's requests fail and its events end. */
    const goDown = (error: PiRpcError) =>
      Effect.suspend(() => {
        if (down !== undefined) return Effect.void;
        down = error;
        return Deferred.fail(wentDown, error).pipe(
          Effect.andThen(Queue.fail(events, error)),
          Effect.andThen(Queue.end(sent)),
          Effect.asVoid,
        );
      });

    const record = (command: PiRpcRecord) =>
      Effect.suspend(() => {
        if (down !== undefined) return Effect.fail(down);
        commands.push(command);
        return Queue.offer(sent, command).pipe(Effect.asVoid);
      });

    const created = (text: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((timestamp): PiUserMessage => ({
          role: "user",
          content: [{ type: "text", text }],
          ...(pi.undated ? {} : { timestamp }),
        })),
      );

    const answer = (command: PiRpcRecord): Effect.Effect<unknown, PiRpcError> => {
      switch (command["type"]) {
        case "get_state": {
          const [provider, id] = state.model?.split("/") ?? [];
          return Effect.succeed({
            ...(provider !== undefined && id !== undefined ? { model: { provider, id } } : {}),
            sessionFile: state.sessionFile,
            sessionId: "scripted",
            isStreaming: state.isStreaming,
            isCompacting: state.isCompacting,
            pendingMessageCount:
              state.pendingMessageCount + queue.steering.length + queue.followUp.length,
          });
        }
        case "prompt":
          return created(expand(String(command["message"]))).pipe(
            Effect.map((message) => {
              if (!state.isStreaming) {
                started.push(message);
                return { disposition: "started" };
              }
              const held = command["streamingBehavior"] === "steer" ? "steering" : "followUp";
              queue[held].push(message);
              return { disposition: "queued" };
            }),
          );
        case "get_commands":
          return Effect.succeed({
            commands: [...skills.keys()].map((name) => ({
              name: `skill:${name}`,
              source: "skill",
              sourceInfo: { path: `/skills/${name}/SKILL.md` },
            })),
          });
        case "set_thinking_level":
          return Effect.undefined;
        case "clear_queue":
          return Effect.succeed({
            steering: texts(queue.steering),
            followUp: texts(queue.followUp),
          });
        case "abort": {
          if (!state.isStreaming) return Effect.undefined;
          state.isStreaming = false;
          return Queue.offerAll(events, state.abortedRun).pipe(Effect.as(undefined));
        }
        default:
          return Effect.fail(
            new PiRpcError({ operation: String(command["type"]), detail: "unknown command" }),
          );
      }
    };

    const terminate = goDown(
      new PiRpcError({ operation: "terminate", detail: "pi process was stopped" }),
    ).pipe(
      // Stopped by a signal, pi has no exit code, as the real transport finds.
      Effect.andThen(
        Deferred.fail(exited, new PiRpcError({ operation: "exit", detail: "pi was terminated" })),
      ),
      Effect.asVoid,
    );
    yield* Effect.addFinalizer(() => terminate);

    const connection: PiRpcConnection = {
      // A live pid, so the driver can read a start time for the lease. Nothing ever signals it.
      pid: process.pid,
      send: record,
      // pi answers from its state when the command arrives, before the test can change it.
      request: (command, timeoutMs = 30_000) => {
        const scripted = command["type"] === "prompt" ? pi.nextPrompt : undefined;
        if (scripted !== undefined) pi.nextPrompt = undefined;
        if (scripted === "refused") {
          return record(command).pipe(
            Effect.andThen(
              Effect.fail(new PiRpcRefusedError({ operation: "prompt", detail: "pi is busy" })),
            ),
          );
        }
        if (scripted === "withheld") {
          return record(command).pipe(
            Effect.andThen(Deferred.await(wentDown)),
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () => Effect.fail(new PiRpcTimeoutError({ operation: "prompt", timeoutMs })),
            }),
          );
        }
        return Effect.exit(answer(command)).pipe(
          Effect.flatMap((answered) => record(command).pipe(Effect.andThen(answered))),
        );
      },
      events,
      exited: Deferred.await(exited),
      terminate,
    };

    const next = (type: string): Effect.Effect<PiRpcRecord> =>
      Queue.take(sent).pipe(
        Effect.catch(() => Effect.die(new Error(`pi went down before a ${type} command`))),
        Effect.filterOrElse(
          (command) => command["type"] === type,
          () => next(type),
        ),
      );

    const pi: ScriptedPi = {
      nextPrompt: undefined,
      get stopped() {
        return down !== undefined;
      },
      forget: Queue.clear(sent).pipe(Effect.ignore),
      launch,
      state,
      started,
      queue,
      skills,
      undated: false,
      take: (from) =>
        Effect.suspend(() => {
          const message = (from === "started" ? started : queue[from]).shift();
          return message === undefined
            ? Effect.die(new Error(`pi holds no ${from} message`))
            : pi.write({ type: "message_start", message }, { type: "message_end", message });
        }),
      commands,
      next,
      write: (...records) => Queue.offerAll(events, records).pipe(Effect.asVoid),
      exit: (code) =>
        Deferred.succeed(exited, code).pipe(
          Effect.andThen(
            goDown(
              new PiRpcError({
                operation: "read",
                detail: `pi process exited with code ${code}`,
              }),
            ),
          ),
        ),
    };
    return { pi, connection };
  });

/** Reads a launch's argv as pi does. */
const readLaunch = (args: ReadonlyArray<string>): Launched & { readonly extension?: string } => {
  const value = (flag: string) => {
    const at = args.indexOf(flag);
    return at === -1 ? undefined : args[at + 1];
  };
  const roleArgs: Array<string> = [];
  for (let at = 0; at < args.length; at++) {
    const flag = args[at]!;
    if (flag === "--mode" || flag === "--session" || flag === "--model" || flag === "-e") {
      at++;
      continue;
    }
    roleArgs.push(flag);
  }
  const extension = value("-e");
  return {
    model: value("--model"),
    resumed: value("--session"),
    roleArgs,
    ...(extension === undefined ? {} : { extension }),
  };
};

/** The pi driver over scripted connections; each launch's pi starts in `initial`'s state. */
export const scriptPiWith = (initial: Partial<PiState> = {}) =>
  Effect.gen(function* () {
    const dir = NodeFS.realpathSync(yield* tempStateDir);
    const sessions = NodePath.join(dir, "sessions");
    NodeFS.mkdirSync(sessions, { recursive: true });
    let started = 0;
    let defaultModel: string | undefined;
    let launching: ScriptedPi | undefined;
    const latest = () => {
      if (launching === undefined) throw new Error("The pi driver has not started");
      return launching;
    };
    const play = <A>(run: (pi: ScriptedPi) => Effect.Effect<A>) =>
      Effect.suspend(() => run(latest()));

    const connect: PiConnect = (launch) =>
      Effect.gen(function* () {
        const launched = readLaunch(launch.args);
        const made = yield* makeScriptedPi(launch, {
          isStreaming: false,
          abortedRun: settled("", { stopReason: "aborted", aborted: true }),
          isCompacting: false,
          pendingMessageCount: 0,
          // pi names a new session's file itself.
          sessionFile: launched.resumed ?? NodePath.join(sessions, `new-${++started}.jsonl`),
          model: launched.model ?? defaultModel,
          ...initial,
        });
        launching = made.pi;
        return made.connection;
      });
    const driver = makePiDriver({ connect });

    let dialogs = 0;

    const scripted = {
      dir,
      sessionRef: NodePath.join(sessions, "existing.jsonl"),
      /** The scripted pi of the newest launch. */
      get pi(): ScriptedPi {
        return latest();
      },
      start: (spec: Partial<StartSpec> = {}) =>
        Effect.gen(function* () {
          const process = yield* driver.start({
            threadId: "thread-1",
            cwd: dir,
            model: "fake/model-1",
            permissionMode: "auto",
            sessionRef: undefined,
            mustResume: false,
            launchArgs: [],
            env: { REGENT_THREAD: "thread-1" },
            ...spec,
          });
          // The probe at start is not the test's to take.
          yield* latest().forget;
          return process;
        }),
      seedSession: (sessionRef: string) =>
        Effect.sync(() => NodeFS.writeFileSync(sessionRef, '{"type":"session"}\n')),
      loseSession: () => Effect.void,
      defaultModel: (model: string) =>
        Effect.sync(() => {
          defaultModel = model;
        }),
      launched: Effect.sync(() => {
        const { model, resumed, roleArgs } = readLaunch(latest().launch.args);
        return { model, resumed, roleArgs };
      }),
      // pi answers each prompt before the driver's call returns, so it has them all by now.
      received: () =>
        Effect.sync(() => {
          const prompts = latest().commands.filter((command) => command["type"] === "prompt");
          const text = (behavior: string) =>
            prompts
              .filter((command) => command["streamingBehavior"] === behavior)
              .map((command) => String(command["message"]));
          return { prompts: text("followUp"), steers: text("steer") };
        }),
      // pi's prompt command carries no id.
      promptIds: Effect.succeed([]),
      interrupts: Effect.sync(
        () => latest().commands.filter((command) => command["type"] === "abort").length,
      ),
      harness: {
        answers: {
          refuseNext: play((pi) =>
            Effect.sync(() => {
              pi.nextPrompt = "refused";
            }),
          ),
          withholdNext: play((pi) =>
            Effect.sync(() => {
              pi.nextPrompt = "withheld";
            }),
          ),
        },
        beginTurn: play((pi) => {
          pi.state.isStreaming = true;
          const echoes = pi.started.splice(0).flatMap((message) => [
            { type: "message_start", message },
            { type: "message_end", message },
          ]);
          return pi.write({ type: "agent_start" }, { type: "turn_start" }, ...echoes);
        }),
        endTurn: (finalText: string) =>
          play((pi) => {
            pi.state.isStreaming = false;
            return pi.write(...settled(finalText, { aborted: false }));
          }),
        // pi ended the run as it took the abort (`abortedRun`).
        endInterruptedTurn: Effect.void,
        // pi reads its oldest steer, and its echo carries no ref.
        readSteer: () =>
          play((pi) => pi.write({ type: "turn_start" }).pipe(Effect.andThen(pi.take("steering")))),
        // pi has no native question: an extension asks through a dialog.
        ask: (question: string) =>
          play((pi) => {
            const id = `dialog-${++dialogs}`;
            return pi
              .write({ type: "extension_ui_request", id, method: "select", title: question })
              .pipe(Effect.andThen(untilAnswered(pi, id)));
          }).pipe(
            Effect.map((response) => (response["cancelled"] === true ? "cancelled" : "answered")),
          ),
        exit: (code: number) => play((pi) => pi.exit(code)),
      },
    } satisfies ScriptedDriver & Record<string, unknown>;
    return scripted;
  });

export const scriptPi = scriptPiWith();

/** Waits for the driver's answer to the dialog with this id. */
const untilAnswered = (pi: ScriptedPi, id: string): Effect.Effect<PiRpcRecord> =>
  pi.next("extension_ui_response").pipe(
    Effect.filterOrElse(
      (response) => response["id"] === id,
      () => untilAnswered(pi, id),
    ),
  );
