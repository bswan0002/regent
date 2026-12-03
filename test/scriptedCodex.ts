/**
 * The Codex Driver with its app-server played in-process: the real JSON-RPC protocol
 * (`../src/codex/appServer/protocol.ts`) over an in-memory `Stdio`, so a test speaks Codex's wire
 * records and reads every message the Driver sent. Its pid is the test runner's own, which only
 * `ps` reads (`processStart`) and nothing signals.
 */
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { makeCodexDriver } from "../src/codex/CodexDriver.ts";
import * as CodexError from "../src/codex/appServer/errors.ts";
import * as CodexProtocol from "../src/codex/appServer/protocol.ts";
import type { AppServer, AppServerOptions } from "../src/codex/appServer/transport.ts";
import { buildAppServerArgs } from "../src/codex/launch.ts";
import type { StartSpec } from "../src/headless/Driver.ts";
import type { ScriptedDriver } from "./driverContract.ts";

/** A JSON-RPC message as it crossed the wire. */
// `any`: these are untyped JSON-RPC records, read field by field as Codex's would be.
export type WireMessage = Record<string, any>;
/** A record's `params`, untyped as `WireMessage` is. */
export type WireParams = WireMessage["params"];

/** One of regent's inputs, as the app-server took it: a prompt (started or queued) or a steer. */
export interface Input {
  readonly kind: "prompt" | "steer";
  readonly text: string;
  readonly clientId: string;
}

const INPUT_KINDS: Readonly<Record<string, Input["kind"]>> = {
  "turn/start": "prompt",
  "thread/queue/add": "prompt",
  "turn/steer": "steer",
};

/** What the app-server answers a request with: a result, or a JSON-RPC error. */
export type Reply =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } };

/** How a request is answered: at once, or once something else has happened first. */
export type Answer = (params: WireParams) => Reply | Effect.Effect<Reply>;

const rpcError = (message: string): Reply => ({ error: { code: -32600, message } });

/** An entry in a thread's queue, which Codex keeps on disk. */
export interface QueuedInput {
  readonly id: string;
  readonly clientUserMessageId: string;
}

/** A turn in a thread's rollout, as `thread/read` with turns returns it. */
export interface RolloutTurn {
  readonly id: string;
  status: string;
  readonly items: Array<Record<string, unknown>>;
  /** Codex's `itemsView`: whether `items` holds every item. */
  itemsView?: "full" | "summary" | "notLoaded";
}

/** State that outlives one app-server, as Codex's rollouts and queue outlive its process. */
export interface CodexHome {
  /** Threads Codex has a rollout for, which `thread/resume` opens. */
  readonly threads: Set<string>;
  /** Each thread's queued input. */
  readonly queues: Map<string, Array<QueuedInput>>;
  /** Each thread's turns. */
  readonly turns: Map<string, Array<RolloutTurn>>;
  /** Threads another writer holds. */
  readonly locked: Set<string>;
  /** The model Codex runs when the thread names none. */
  defaultModel: string;
  /** How every app-server answers these requests, in place of its own answer. */
  readonly answers: Map<string, Answer>;
}

export const makeCodexHome = (): CodexHome => ({
  threads: new Set(),
  queues: new Map(),
  turns: new Map(),
  locked: new Set(),
  defaultModel: "codex-default",
  answers: new Map(),
});

export interface ScriptedAppServer {
  readonly options: AppServerOptions;
  /** Every message the Driver sent, in order. */
  readonly sent: ReadonlyArray<WireMessage>;
  /** The params of each request or notification the Driver sent with this method. */
  readonly requests: (method: string) => ReadonlyArray<WireParams>;
  /** Waits until the Driver has sent this many messages with this method, and returns them. */
  readonly untilSent: (method: string, count?: number) => Effect.Effect<ReadonlyArray<WireParams>>;
  /** regent's inputs, in the order the Driver sent them. */
  readonly inputs: () => ReadonlyArray<Input>;
  /** Waits until what the Driver sent passes this check. */
  readonly until: (ready: () => boolean) => Effect.Effect<void>;
  /** Changes how the app-server answers a request. */
  readonly answer: (method: string, reply: Answer) => void;
  /** Answers only the next request to any of these methods this way. */
  readonly answerNext: (methods: ReadonlyArray<string>, reply: Answer) => void;
  /** The Codex thread this app-server opened. */
  readonly threadId: () => string;
  /** Background terminals the running turn left. `clean` stops them unless `stubborn`. */
  readonly terminals: Set<string>;
  stubborn: boolean;
  /** Sends a notification about this thread. */
  readonly notify: (method: string, params?: Record<string, unknown>) => Effect.Effect<void>;
  /** Starts a turn: `turn/started`, then the input that opened it, if a client's. */
  readonly startTurn: (input?: {
    readonly text: string;
    readonly clientId: string;
  }) => Effect.Effect<string>;
  /** A user message item in the running turn: Codex read this input. */
  readonly readInput: (text: string, clientId: string) => Effect.Effect<void>;
  /** Ends the running turn, with the agent's final message first if any. */
  readonly endTurn: (
    status: "completed" | "interrupted" | "failed",
    options?: {
      readonly text?: string;
      /** Codex's `TurnError`: its message, with the `codexErrorInfo` that classes it. */
      readonly error?: string | { readonly message: string; readonly codexErrorInfo: unknown };
    },
  ) => Effect.Effect<void>;
  /** Sends a server request and returns its id. The Driver's answer comes from `answerOf`. */
  readonly ask: (method: string, params: Record<string, unknown>) => Effect.Effect<number>;
  /** Waits for the Driver's answer to a server request. */
  readonly answerOf: (id: number) => Effect.Effect<WireMessage>;
  /** Codex settles a server request itself (`serverRequest/resolved`). */
  readonly settle: (id: number) => Effect.Effect<void>;
  /** The process exits by itself. */
  readonly exit: (code: number) => Effect.Effect<void>;
}

/** An app-server factory for `makeCodexDriver`, and the app-servers it started. */
export const makeScriptedAppServers = (home: CodexHome = makeCodexHome()) => {
  const started: Array<ScriptedAppServer> = [];
  let threadsOpened = 0;
  const factory = Effect.fn("ScriptedAppServer.start")(function* (options: AppServerOptions) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
    const exited = yield* Deferred.make<number | undefined>();
    const drained = yield* Deferred.make<void>();
    const sent: Array<WireMessage> = [];
    const waiters = new Set<{
      readonly ready: () => boolean;
      readonly done: Deferred.Deferred<void>;
    }>();
    const replies = new Map<number, Deferred.Deferred<WireMessage>>();
    const overrides = new Map<string, Answer>();
    const queueOf = (thread: string) => {
      const found = home.queues.get(thread);
      if (found !== undefined) return found;
      const made: Array<QueuedInput> = [];
      home.queues.set(thread, made);
      return made;
    };
    const turnsOf = (thread: string) => {
      const found = home.turns.get(thread);
      if (found !== undefined) return found;
      const made: Array<RolloutTurn> = [];
      home.turns.set(thread, made);
      return made;
    };
    let nextQueued = 0;
    let next: { readonly methods: ReadonlyArray<string>; readonly reply: Answer } | undefined;
    const terminals = new Set<string>();
    let threadId = "";
    let activeTurn: string | undefined;
    let turns = 0;
    let nextServerRequest = 1000;

    const write = (message: WireMessage) =>
      Queue.offer(inbound, encoder.encode(`${JSON.stringify(message)}\n`)).pipe(Effect.asVoid);

    const ofMethod = (method: string) =>
      sent.filter((message) => message["method"] === method).map((message) => message["params"]);

    const opened = (id: string, params: WireParams): Reply => {
      threadId = id;
      home.threads.add(id);
      return {
        result: {
          thread: { id, path: `/scripted-codex/${id}.jsonl` },
          model: params.model ?? home.defaultModel,
        },
      };
    };

    const builtIn = (method: string, params: WireParams): Reply => {
      switch (method) {
        case "initialize":
          return { result: { userAgent: "scripted-codex/0.172.0" } };
        case "thread/start":
          return opened(`thread-${++threadsOpened}`, params);
        case "thread/resume":
          if (home.locked.has(params.threadId)) {
            return rpcError(`thread ${params.threadId} already has an active writer`);
          }
          if (!home.threads.has(params.threadId)) {
            return rpcError(`thread not found: ${params.threadId}`);
          }
          return opened(params.threadId, params);
        case "thread/name/set":
          return { result: {} };
        case "thread/queue/delete": {
          const queued = queueOf(params.threadId);
          const index = queued.findIndex((entry) => entry.id === params.queuedSubmissionId);
          if (index !== -1) queued.splice(index, 1);
          return { result: { deleted: index !== -1 } };
        }
        case "turn/start":
          return { result: { turn: { id: `turn-${turns + 1}`, status: "inProgress" } } };
        case "thread/queue/add": {
          const queuedSubmission = {
            id: `q-${++nextQueued}`,
            clientUserMessageId: params.clientUserMessageId,
          };
          queueOf(params.threadId).push(queuedSubmission);
          return { result: { queuedSubmission } };
        }
        case "thread/queue/list":
          // As Codex 0.173.0 answers for a thread it has no rollout for.
          if (!home.threads.has(params.threadId)) {
            return rpcError(
              `failed to read thread: invalid thread-store request: no rollout found for thread id ${params.threadId}`,
            );
          }
          return { result: { data: [...queueOf(params.threadId)], nextCursor: null } };
        case "thread/read":
          if (!home.threads.has(params.threadId)) {
            return rpcError(`thread not found: ${params.threadId}`);
          }
          return {
            result: {
              thread: {
                id: params.threadId,
                turns: params.includeTurns === true ? turnsOf(params.threadId) : [],
              },
            },
          };
        case "turn/steer":
          return activeTurn === undefined
            ? rpcError("no active turn to steer")
            : { result: { turnId: activeTurn } };
        case "turn/interrupt":
          return activeTurn === undefined
            ? rpcError("no active turn to interrupt")
            : { result: {} };
        case "thread/backgroundTerminals/clean":
          if (!server.stubborn) terminals.clear();
          return { result: {} };
        case "thread/backgroundTerminals/list":
          return {
            result: {
              data: [...terminals].map((itemId) => ({
                itemId,
                processId: itemId,
                command: "sleep 1000",
              })),
              nextCursor: null,
            },
          };
        default:
          return { error: { code: -32601, message: `Method not found: ${method}` } };
      }
    };

    /** One message the Driver wrote: recorded, then answered if it was a request. */
    const receive = Effect.fnUntraced(function* (message: WireMessage) {
      sent.push(message);
      for (const waiter of waiters) {
        if (waiter.ready()) {
          waiters.delete(waiter);
          yield* Deferred.succeed(waiter.done, undefined);
        }
      }
      if (typeof message["method"] !== "string") {
        const reply = replies.get(Number(message["id"]));
        if (reply !== undefined) yield* Deferred.succeed(reply, message);
        return;
      }
      if (message["id"] === undefined) return;
      const method = message["method"] as string;
      const params = message["params"] ?? {};
      const once = next?.methods.includes(method) === true ? next.reply : undefined;
      if (once !== undefined) next = undefined;
      const answered = (
        once ??
        overrides.get(method) ??
        home.answers.get(method) ??
        ((p: WireParams) => builtIn(method, p))
      )(params);
      const reply = Effect.isEffect(answered) ? yield* answered : answered;
      yield* write({ id: message["id"], ...reply });
    });

    const stdio = Stdio.make({
      args: Effect.succeed([]),
      // Ends once the Driver has read everything Codex wrote before it exited.
      stdin: Stream.fromQueue(inbound).pipe(Stream.ensuring(Deferred.succeed(drained, undefined))),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : decoder.decode(chunk))
              .split("\n")
              .filter((line) => line.length > 0),
            (line) => receive(JSON.parse(line) as WireMessage),
            { discard: true },
          ),
        ),
      stderr: () => Sink.drain,
    });
    const protocol = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
      stdio,
      terminationError: Deferred.await(exited).pipe(
        Effect.map(
          (code) =>
            new CodexError.CodexAppServerProcessExitedError({
              ...(code === undefined ? {} : { code }),
              pid: process.pid,
            }),
        ),
      ),
      onRequest: options.onRequest,
      onNotification: options.onNotification,
    });

    /** As a process that exits: what it wrote reaches the Driver, then its socket closes. */
    const exit = (code: number | undefined) =>
      Queue.end(inbound).pipe(
        Effect.andThen(Deferred.await(drained)),
        Effect.andThen(Deferred.succeed(exited, code)),
      );

    const notify = (method: string, params: Record<string, unknown> = {}) =>
      write({ method, params: { threadId, ...params } });

    const readInput = (text: string, clientId: string) =>
      Effect.suspend(() => {
        const item = { type: "userMessage", id: `u-${clientId}`, clientId, content: [{ text }] };
        turnsOf(threadId)
          .find((turn) => turn.id === activeTurn)
          ?.items.push(item);
        return notify("item/started", { turnId: activeTurn, item });
      });

    /** Checked each time the Driver sends a message. */
    const until = (ready: () => boolean) =>
      Effect.suspend(() =>
        ready()
          ? Effect.void
          : Deferred.make<void>().pipe(
              Effect.tap((done) => Effect.sync(() => waiters.add({ ready, done }))),
              Effect.flatMap(Deferred.await),
            ),
      );

    const server: ScriptedAppServer = {
      options,
      sent,
      requests: ofMethod,
      until,
      inputs: () =>
        sent.flatMap((message) => {
          const kind = INPUT_KINDS[message["method"]];
          return kind === undefined
            ? []
            : [
                {
                  kind,
                  text: String(message["params"].input[0].text),
                  clientId: String(message["params"].clientUserMessageId),
                },
              ];
        }),
      untilSent: (method, count = 1) =>
        until(() => ofMethod(method).length >= count).pipe(Effect.map(() => ofMethod(method))),
      answer: (method, reply) => {
        overrides.set(method, reply);
      },
      answerNext: (methods, reply) => {
        next = { methods, reply };
      },
      threadId: () => threadId,
      terminals,
      stubborn: false,
      notify,
      startTurn: (input) =>
        Effect.suspend(() => {
          const turnId = `turn-${++turns}`;
          activeTurn = turnId;
          turnsOf(threadId).push({ id: turnId, status: "inProgress", items: [] });
          // A queued prompt leaves Codex's queue as its turn starts.
          const queued = queueOf(threadId);
          const taken = queued.findIndex((entry) => entry.clientUserMessageId === input?.clientId);
          if (taken !== -1) queued.splice(taken, 1);
          return notify("turn/started", { turn: { id: turnId, status: "inProgress" } }).pipe(
            Effect.andThen(
              input === undefined ? Effect.void : readInput(input.text, input.clientId),
            ),
            Effect.as(turnId),
          );
        }),
      readInput,
      endTurn: (status, options = {}) =>
        Effect.suspend(() => {
          const turnId = activeTurn;
          activeTurn = undefined;
          const turn = turnsOf(threadId).find((entry) => entry.id === turnId);
          if (turn !== undefined) turn.status = status;
          return Effect.gen(function* () {
            if (options.text !== undefined) {
              yield* notify("item/completed", {
                turnId,
                item: { type: "agentMessage", id: `a-${turnId}`, text: options.text },
              });
            }
            yield* notify("turn/completed", {
              turn: {
                id: turnId,
                status,
                error:
                  options.error === undefined
                    ? null
                    : typeof options.error === "string"
                      ? { message: options.error, codexErrorInfo: null }
                      : options.error,
              },
            });
          });
        }),
      ask: (method, params) =>
        Effect.gen(function* () {
          const id = nextServerRequest++;
          replies.set(id, yield* Deferred.make<WireMessage>());
          yield* write({ id, method, params: { threadId, turnId: activeTurn, ...params } });
          return id;
        }),
      answerOf: (id) =>
        Effect.suspend(() => {
          const reply = replies.get(id);
          return reply === undefined
            ? Effect.die(new Error(`no server request ${id}`))
            : Deferred.await(reply);
        }),
      settle: (id) => notify("serverRequest/resolved", { requestId: id }),
      exit: (code) => exit(code),
    };
    started.push(server);

    // As a stopped app-server: its socket closes and it exits.
    const terminate = Effect.suspend(() =>
      Deferred.isDoneUnsafe(exited) ? Effect.void : exit(0),
    ).pipe(Effect.andThen(Deferred.await(exited)), Effect.asVoid);
    // The real transport stops its process when the starter's scope closes.
    yield* Effect.addFinalizer(() => terminate);

    return {
      pid: process.pid,
      socketPath: "/scripted-codex/s.sock",
      request: protocol.request,
      notify: protocol.notify,
      exited: Deferred.await(exited),
      terminate,
    } satisfies AppServer;
  });
  return {
    factory,
    home,
    started,
    /** The newest app-server. */
    get latest(): ScriptedAppServer {
      const server = started.at(-1);
      if (server === undefined) throw new Error("The Codex Driver has not started");
      return server;
    },
  };
};

/** The env the Driver passes on to its Adapter and the agent's shells. */
export const CODEX_ENV = {
  REGENT_THREAD: "thread-1",
  REGENT_TOKEN: "token-1",
  REGENT_SOCKET: "/regent/daemon.sock",
};

/** regent's own arguments after a Role's. */
const REGENT_ARGS = buildAppServerArgs([]);

export const scriptCodex = Effect.sync(() => {
  const servers = makeScriptedAppServers();
  const driver = makeCodexDriver({
    appServer: servers.factory,
    adapter: { command: "/usr/bin/true", args: ["adapter"] },
  });
  const latest = () => servers.latest;
  const inputs = () => latest().inputs();
  /** Dies unless the app-server took an input with this ref: Codex only names what it got. */
  const took = (ref: string) =>
    Effect.suspend(() => {
      const input = inputs().find((entry) => entry.clientId === ref);
      return input === undefined
        ? Effect.die(new Error(`Codex never received ${ref}`))
        : Effect.succeed(input);
    });
  /** Inputs the turn already read, so a new turn opens with the next one. */
  const read = new Set<string>();

  const scripted = {
    // Codex names a thread with a UUIDv7.
    sessionRef: "019a0000-0000-7000-8000-000000000000",
    servers,
    get server(): ScriptedAppServer {
      return latest();
    },
    start: (spec: Partial<StartSpec> = {}) =>
      driver.start({
        threadId: "thread-1",
        cwd: "/scripted/cwd",
        model: "gpt-6-luna",
        permissionMode: "manual",
        sessionRef: undefined,
        mustResume: false,
        launchArgs: [],
        ...spec,
        env: { ...CODEX_ENV, ...spec.env },
      }),
    seedSession: (sessionRef: string) => Effect.sync(() => servers.home.threads.add(sessionRef)),
    loseSession: (sessionRef: string) => Effect.sync(() => servers.home.threads.delete(sessionRef)),
    defaultModel: (model: string) =>
      Effect.sync(() => {
        servers.home.defaultModel = model;
      }),
    launched: Effect.sync(() => {
      const server = latest();
      const resumed = server.requests("thread/resume")[0];
      const args = server.options.args;
      const roleArgs = args.slice(0, args.length - REGENT_ARGS.length);
      if (args.slice(roleArgs.length).some((arg, index) => arg !== REGENT_ARGS[index])) {
        throw new Error(`The app-server's args do not end with regent's own: ${args.join(" ")}`);
      }
      return {
        model: (resumed ?? server.requests("thread/start")[0])?.model,
        resumed: resumed?.threadId,
        roleArgs,
      };
    }),
    received: (count: number) =>
      Effect.gen(function* () {
        yield* latest().until(() => inputs().length >= count);
        const all = inputs();
        return {
          prompts: all.filter((input) => input.kind === "prompt").map((input) => input.text),
          steers: all.filter((input) => input.kind === "steer").map((input) => input.text),
        };
      }),
    promptIds: Effect.sync(() => inputs().map((input) => input.clientId)),
    interrupts: Effect.sync(() => latest().requests("turn/interrupt").length),
    harness: {
      answers: {
        refuseNext: Effect.sync(() =>
          latest().answerNext(Object.keys(INPUT_KINDS), () => rpcError("Codex refused the input")),
        ),
        // Waits without blocking the app-server's later answers.
        withholdNext: Effect.sync(() =>
          latest().answerNext(Object.keys(INPUT_KINDS), () => Effect.never),
        ),
      },
      // The turn opens with the oldest prompt it has not read.
      beginTurn: Effect.suspend(() => {
        const next = inputs().find((input) => input.kind === "prompt" && !read.has(input.clientId));
        if (next !== undefined) read.add(next.clientId);
        return latest().startTurn(next).pipe(Effect.asVoid);
      }),
      endTurn: (finalText: string, promptRefs: ReadonlyArray<string>) =>
        Effect.forEach(promptRefs, took).pipe(
          Effect.andThen(latest().endTurn("completed", { text: finalText })),
        ),
      endInterruptedTurn: Effect.suspend(() => latest().endTurn("interrupted")),
      readSteer: (ref: string) =>
        took(ref).pipe(
          Effect.tap(() => Effect.sync(() => read.add(ref))),
          Effect.flatMap((input) => latest().readInput(input.text, ref)),
        ),
      // `request_user_input`: a Child's is answered at once; anyone else's is cancelled.
      ask: (question: string) =>
        Effect.gen(function* () {
          const server = latest();
          const id = yield* server.ask("item/tool/requestUserInput", {
            itemId: "input-1",
            questions: [
              { id: "q", header: "Q", question, isOther: false, isSecret: false, options: null },
            ],
          });
          const reply = yield* server.answerOf(id);
          // A cancelled request is answered with no answers at all.
          const answers = reply["result"]?.answers?.["q"]?.answers;
          return Array.isArray(answers) ? answers.join("\n") : "";
        }),
      exit: (code: number) => Effect.suspend(() => latest().exit(code)),
    },
  } satisfies ScriptedDriver & Record<string, unknown>;
  return scripted;
});
