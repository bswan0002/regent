/**
 * The OpenCode driver with its server played in-process: an `OpenCodeServerFactory` whose
 * requests are answered here and whose events are OpenCode 2's, in the shapes t3code recorded
 * from a real server (`apps/server/src/orchestration-v2/testkit/fixtures/opencode2_*`, commit
 * 73c1866, MIT, see THIRD_PARTY_NOTICES.md). A test reads every request the driver sent and
 * plays the server's events. Its pid is the test runner's own, which only `ps` reads
 * (`processStart`) and nothing signals.
 */
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { StartSpec } from "../src/headless/Driver.ts";
import { buildServeArgs } from "../src/opencode/launch.ts";
import {
  field,
  makeOpenCodeDriver,
  type OpenCodeServerFactory,
  REGENT_KEY,
} from "../src/opencode/OpenCodeDriver.ts";
import type { OpenCodeModel } from "../src/opencode/policy.ts";
import {
  type HttpMethod,
  OpenCodeError,
  type OpenCodeEvent,
  type OpenCodeServer,
  type OpenCodeServerOptions,
} from "../src/opencode/server.ts";
import type { ScriptedDriver } from "./driverContract.ts";

// `any`: request bodies are untyped JSON, read field by field as OpenCode's would be.
export type Json = Record<string, any>;

/** One request the driver sent. */
export interface Sent {
  readonly method: HttpMethod;
  readonly path: string;
  /** The path with its ids replaced, as `answer` names it: `POST /api/session/:id/prompt`. */
  readonly route: string;
  readonly query: URLSearchParams;
  readonly body: Json | undefined;
}

/** An input in a session's inbox, as OpenCode keeps it until the model reads it. */
export interface InboxItem {
  readonly id: string;
  readonly sessionID: string;
  readonly type: "user";
  readonly payload: { readonly text: string; readonly metadata?: Json };
  readonly delivery: "steer" | "queue";
}

/** A session as OpenCode keeps it in its database: what outlives one server. */
export interface ScriptedSession {
  readonly id: string;
  model: OpenCodeModel | undefined;
  permissions: ReadonlyArray<Json>;
  readonly inbox: Array<InboxItem>;
  /** The user messages the model read, newest last. */
  readonly messages: Array<Json>;
}

/** What OpenCode answers: a status and body. A status outside 2xx is a refusal. */
export type Reply = { readonly status: number; readonly body?: unknown };
/** How a request is answered; `builtIn` is the server's own answer, for one that takes it first. */
export type Answer = (
  sent: Sent,
  builtIn: (sent: Sent) => Effect.Effect<Reply>,
) => Reply | Effect.Effect<Reply>;

/** State that outlives one server, as OpenCode's database does. */
export interface OpenCodeHome {
  readonly sessions: Map<string, ScriptedSession>;
  /** The model a session with none runs (`GET /api/model/default`). */
  defaultModel: OpenCodeModel | undefined;
  /** The ids of the skills it lists (`GET /api/skill`). */
  readonly skills: Array<string>;
  /** Shell jobs by session (`GET /api/experimental/job`). */
  readonly jobs: Map<string, Array<Json>>;
}

export const makeOpenCodeHome = (): OpenCodeHome => ({
  sessions: new Map(),
  defaultModel: { providerID: "opencode", id: "default-model" },
  skills: [],
  jobs: new Map(),
});

/** The route a path takes, with its ids as `:id`. */
const routeOf = (method: HttpMethod, path: string) =>
  `${method} ${path
    .split("/")
    .map((part) => (/^(ses|msg|per|frm|prt)_/.test(part) ? ":id" : part))
    .join("/")}`;

/** The most messages one page of `GET /api/session/:id/message` holds here. */
const PAGE_CAP = 4;

const ok = (body?: unknown): Reply => ({ status: 200, body });
const notFound = (what: string): Reply => ({
  status: 404,
  body: { name: "NotFoundError", data: { message: `${what} not found` } },
});

/** How the driver ended a form: answered, or cancelled with the message the model reads. */
export type FormOutcome =
  | { readonly cancelled: string | undefined }
  | { readonly answer: Json | undefined };

export interface ScriptedOpenCodeServer {
  readonly options: OpenCodeServerOptions;
  readonly sent: ReadonlyArray<Sent>;
  /** The requests to this route, in order. */
  readonly requests: (route: string) => ReadonlyArray<Sent>;
  /** Waits until the requests the driver sent pass this check. */
  readonly until: (ready: () => boolean) => Effect.Effect<void>;
  /** Waits until the driver has sent this many requests to this route, and returns them. */
  readonly untilSent: (route: string, count?: number) => Effect.Effect<ReadonlyArray<Sent>>;
  /** Changes how the server answers a route. */
  readonly answer: (route: string, reply: Answer) => void;
  /** Answers only the next request to any of these routes this way. */
  readonly answerNext: (routes: ReadonlyArray<string>, reply: Answer) => void;
  /** The session the driver opened or resumed. */
  readonly sessionId: () => string;
  /** The session as OpenCode keeps it. */
  readonly session: () => ScriptedSession;
  /** regent's and others' inputs, in the order they reached the inbox. */
  readonly inputs: () => ReadonlyArray<InboxItem & { readonly kind: "prompt" | "steer" }>;
  /** An event, as OpenCode sends it. */
  readonly emit: (type: string, data: Json) => Effect.Effect<void>;
  /** An event about the driver's session. */
  readonly emitSession: (type: string, data?: Json) => Effect.Effect<void>;
  /** Another client (an attached TUI) prompts the session. */
  readonly userPrompt: (text: string) => Effect.Effect<InboxItem>;
  /** An execution starts. */
  readonly startExecution: Effect.Effect<void>;
  /** The model reads an inbox item. */
  readonly deliver: (inboxId: string) => Effect.Effect<void>;
  /** The running execution ends, with the model's last text first if any. */
  readonly endExecution: (
    status: "succeeded" | "failed" | "interrupted",
    options?: { readonly text?: string; readonly error?: Json },
  ) => Effect.Effect<void>;
  /** Whether an execution runs. */
  readonly executing: () => boolean;
  /** OpenCode asks for a permission, and returns its id. */
  readonly askPermission: (options: {
    readonly action: string;
    readonly resources: ReadonlyArray<string>;
    readonly sessionID?: string;
  }) => Effect.Effect<string>;
  /** Waits for the driver's reply to a permission request. */
  readonly permissionReply: (id: string) => Effect.Effect<Json>;
  /** A question tool opens a form, and returns its id. */
  readonly askForm: (question: string, sessionID?: string) => Effect.Effect<string>;
  /** Waits for the driver to answer or cancel a form: the answer, or the cancel's message. */
  readonly formOutcome: (id: string) => Effect.Effect<FormOutcome>;
  /** The process exits by itself. */
  readonly exit: (code: number) => Effect.Effect<void>;
}

/** A server factory for `makeOpenCodeDriver`, and the servers it started. */
export const makeScriptedOpenCodeServers = (home: OpenCodeHome = makeOpenCodeHome()) => {
  const started: Array<ScriptedOpenCodeServer> = [];
  let nextId = 0;
  const id = (prefix: string) => `${prefix}_${String(++nextId).padStart(12, "0")}scripted`;

  const factory: OpenCodeServerFactory = Effect.fn("ScriptedOpenCodeServer.start")(function* (
    options: OpenCodeServerOptions,
  ) {
    const events = yield* Queue.unbounded<OpenCodeEvent, Cause.Done>();
    const exited = yield* Deferred.make<number | undefined>();
    const sent: Array<Sent> = [];
    const waiters = new Set<{
      readonly ready: () => boolean;
      readonly done: Deferred.Deferred<void>;
    }>();
    const overrides = new Map<string, Answer>();
    let next: { readonly routes: ReadonlyArray<string>; readonly reply: Answer } | undefined;
    const kinds = new Map<string, "prompt" | "steer">();
    const order: Array<InboxItem> = [];
    const permissionReplies = new Map<string, Deferred.Deferred<Json>>();
    const formOutcomes = new Map<string, Deferred.Deferred<FormOutcome>>();
    let sessionId = "";
    let executing = false;

    const emit = (type: string, data: Json) =>
      Queue.offer(events, { type, data }).pipe(Effect.asVoid);
    const sessionOf = (sid: string) => home.sessions.get(sid);
    const current = () => {
      const found = sessionOf(sessionId);
      if (found === undefined) throw new Error("The scripted OpenCode server has no session");
      return found;
    };

    const enqueue = Effect.fnUntraced(function* (
      session: ScriptedSession,
      text: string,
      delivery: "steer" | "queue",
      metadata: Json | undefined,
    ) {
      const item: InboxItem = {
        id: id("msg"),
        sessionID: session.id,
        type: "user",
        payload: { text, ...(metadata === undefined ? {} : { metadata }) },
        delivery,
      };
      session.inbox.push(item);
      order.push(item);
      kinds.set(item.id, delivery === "steer" && executing ? "steer" : "prompt");
      yield* wake;
      yield* emit("session.inbox.enqueued", {
        inboxID: item.id,
        sessionID: session.id,
        item: { type: item.type, payload: item.payload, delivery },
      });
      return item;
    });

    /** Checked each time the driver sends a request, and each time an input reaches the inbox. */
    const wake = Effect.suspend(() => {
      const ready = [...waiters].filter((waiter) => waiter.ready());
      for (const waiter of ready) waiters.delete(waiter);
      return Effect.forEach(ready, (waiter) => Deferred.succeed(waiter.done, undefined), {
        discard: true,
      });
    });

    const builtIn = Effect.fnUntraced(function* (request: Sent) {
      const parts = request.path.split("/");
      const sid = parts.find((part) => part.startsWith("ses_")) ?? parts[3] ?? "";
      const session = sessionOf(sid);
      switch (request.route) {
        case "POST /api/session": {
          const body = request.body ?? {};
          const created: ScriptedSession = {
            id: String(body["id"] ?? id("ses")),
            model: body["model"] ?? undefined,
            permissions: body["permissions"] ?? [],
            inbox: [],
            messages: [],
          };
          if (home.sessions.has(created.id)) return { status: 409, body: { name: "Conflict" } };
          home.sessions.set(created.id, created);
          sessionId = created.id;
          yield* emit("session.created", { sessionID: created.id });
          return ok({
            data: { id: created.id, ...(created.model ? { model: created.model } : {}) },
          });
        }
        case "GET /api/session/:id": {
          if (session === undefined) return notFound(`Session ${sid}`);
          sessionId = sid;
          return ok({ data: { id: sid, ...(session.model ? { model: session.model } : {}) } });
        }
        case "PATCH /api/session/:id":
          if (session === undefined) return notFound(`Session ${sid}`);
          if (request.body?.["permissions"] !== undefined) {
            session.permissions = request.body["permissions"];
          }
          return ok({ data: { id: sid } });
        case "POST /api/session/:id/model":
          if (session === undefined) return notFound(`Session ${sid}`);
          session.model = request.body?.["model"];
          yield* emit("session.model.selected", { sessionID: sid, model: session.model });
          return ok({ data: null });
        case "GET /api/skill":
          return ok({ data: home.skills.map((id) => ({ id })) });
        case "GET /api/model/default":
          return ok({
            data:
              home.defaultModel === undefined
                ? null
                : {
                    id: home.defaultModel.id,
                    modelID: home.defaultModel.id,
                    providerID: home.defaultModel.providerID,
                    name: home.defaultModel.id,
                  },
          });
        case "PUT /api/experimental/session/:id/instructions/entries/regent":
        case "PUT /api/session/:id/environment":
          return session === undefined ? notFound(`Session ${sid}`) : ok({ data: null });
        case "POST /api/session/:id/prompt": {
          if (session === undefined) return notFound(`Session ${sid}`);
          const body = request.body ?? {};
          const item = yield* enqueue(
            session,
            String(body["text"]),
            body["delivery"] === "steer" ? "steer" : "queue",
            body["metadata"],
          );
          return ok({ data: item });
        }
        case "GET /api/session/:id/inbox":
          return session === undefined
            ? notFound(`Session ${sid}`)
            : ok({ data: [...session.inbox] });
        case "DELETE /api/session/:id/inbox/:id": {
          if (session === undefined) return notFound(`Session ${sid}`);
          const inboxId = parts[5] ?? "";
          const index = session.inbox.findIndex((item) => item.id === inboxId);
          // As OpenCode 2.4.6: an item it no longer holds is cancelled with success, as a no-op.
          if (index === -1) return { status: 204 };
          session.inbox.splice(index, 1);
          yield* emit("session.inbox.cancelled", { sessionID: sid, inboxID: inboxId });
          return ok({ data: null });
        }
        case "GET /api/session/:id/message": {
          if (session === undefined) return notFound(`Session ${sid}`);
          // Newest first, in pages: the first with the query, each next with its cursor only.
          const cursor = request.query.get("cursor");
          if (cursor !== null && request.query.has("order")) {
            return { status: 400, body: { name: "BadRequest" } };
          }
          // Pages smaller than regent asks for, so a reader follows the cursor.
          const limit = Math.min(Number(request.query.get("limit") ?? PAGE_CAP), PAGE_CAP);
          const start = cursor === null ? 0 : Number(cursor);
          const newest = [...session.messages].reverse();
          const page = newest.slice(start, start + limit);
          const after = start + page.length;
          return ok({
            data: page,
            cursor: { next: after < newest.length ? String(after) : null, previous: null },
          });
        }
        case "POST /api/session/:id/interrupt":
          return ok({ data: { interrupted: executing } });
        case "POST /api/session/:id/permission/:id/reply": {
          const reply = permissionReplies.get(parts[5] ?? "");
          if (reply === undefined) return notFound("Permission request");
          yield* Deferred.succeed(reply, request.body ?? {});
          yield* emit("permission.replied", {
            sessionID: sid,
            requestID: parts[5],
            reply: request.body?.["decision"],
          });
          return ok({ data: null });
        }
        case "POST /api/session/:id/form/:id/reply":
        case "DELETE /api/session/:id/form/:id": {
          const formId = parts[5] ?? "";
          const outcome = formOutcomes.get(formId);
          if (outcome === undefined) return notFound("Form");
          const cancelled = request.method === "DELETE";
          yield* Deferred.succeed(
            outcome,
            cancelled
              ? { cancelled: request.query.get("message") ?? undefined }
              : { answer: request.body?.["answer"] },
          );
          yield* emit(cancelled ? "form.cancelled" : "form.replied", {
            id: formId,
            sessionID: sid,
          });
          return ok({ data: null });
        }
        case "GET /api/experimental/job":
          return ok({ data: home.jobs.get(request.query.get("sessionID") ?? "") ?? [] });
        default:
          return notFound(`Route ${request.route}`);
      }
    });

    const until = (ready: () => boolean) =>
      Effect.suspend(() =>
        ready()
          ? Effect.void
          : Deferred.make<void>().pipe(
              Effect.tap((done) => Effect.sync(() => waiters.add({ ready, done }))),
              Effect.flatMap(Deferred.await),
            ),
      );

    const request = (
      method: HttpMethod,
      target: string,
      body?: unknown,
    ): Effect.Effect<unknown, OpenCodeError> =>
      Effect.gen(function* () {
        const [path = "", search = ""] = target.split("?");
        const route = routeOf(method, path);
        const record: Sent = {
          method,
          path,
          route,
          query: new URLSearchParams(search),
          body: body as Json | undefined,
        };
        if (Deferred.isDoneUnsafe(exited)) {
          return yield* new OpenCodeError({ operation: route, detail: "connection refused" });
        }
        sent.push(record);
        yield* wake;
        const once = next?.routes.includes(route) === true ? next.reply : undefined;
        if (once !== undefined) next = undefined;
        const answered = (once ?? overrides.get(route) ?? builtIn)(record, builtIn);
        // As a socket that closes: a request in flight when the process exits gets no answer.
        const reply = yield* Effect.raceFirst(
          Effect.isEffect(answered) ? answered : Effect.succeed(answered),
          Deferred.await(exited).pipe(
            Effect.andThen(
              Effect.fail(new OpenCodeError({ operation: route, detail: "socket hang up" })),
            ),
          ),
        );
        if (reply.status < 200 || reply.status >= 300) {
          return yield* new OpenCodeError({
            operation: route,
            detail: `HTTP ${reply.status}: ${String(field(field(reply.body, "data"), "message") ?? "")}`,
            status: reply.status,
          });
        }
        return reply.body;
      });

    const exit = (code: number | undefined) =>
      Effect.suspend(() =>
        Deferred.isDoneUnsafe(exited)
          ? Effect.void
          : Queue.end(events).pipe(Effect.andThen(Deferred.succeed(exited, code)), Effect.asVoid),
      );

    const deliver = (inboxId: string) =>
      Effect.suspend(() => {
        const session = current();
        const index = session.inbox.findIndex((item) => item.id === inboxId);
        if (index === -1) return Effect.die(new Error(`No inbox item ${inboxId}`));
        const [item] = session.inbox.splice(index, 1);
        session.messages.push({
          id: item!.id,
          type: "user",
          text: item!.payload.text,
          ...(item!.payload.metadata === undefined ? {} : { metadata: item!.payload.metadata }),
        });
        return emit("session.inbox.delivered", { sessionID: session.id, inboxID: inboxId });
      });

    const server: ScriptedOpenCodeServer = {
      options,
      sent,
      requests: (route) => sent.filter((request) => request.route === route),
      until,
      untilSent: (route, count = 1) =>
        until(() => sent.filter((request) => request.route === route).length >= count).pipe(
          Effect.map(() => sent.filter((request) => request.route === route)),
        ),
      answer: (route, reply) => {
        overrides.set(route, reply);
      },
      answerNext: (routes, reply) => {
        next = { routes, reply };
      },
      sessionId: () => sessionId,
      session: current,
      inputs: () =>
        order
          .filter((item) => item.sessionID === sessionId)
          .map((item) => ({ ...item, kind: kinds.get(item.id) ?? "prompt" })),
      emit,
      emitSession: (type, data = {}) => emit(type, { sessionID: sessionId, ...data }),
      userPrompt: (text) => Effect.suspend(() => enqueue(current(), text, "queue", undefined)),
      startExecution: Effect.suspend(() => {
        executing = true;
        return emit("session.execution.started", { sessionID: sessionId });
      }),
      deliver,
      endExecution: (status, endOptions = {}) =>
        Effect.gen(function* () {
          executing = false;
          if (endOptions.text !== undefined) {
            yield* emit("session.text.ended", { sessionID: sessionId, text: endOptions.text });
          }
          yield* emit(`session.execution.${status}`, {
            sessionID: sessionId,
            ...(status === "failed"
              ? { error: endOptions.error ?? { type: "unknown", message: "it failed" } }
              : {}),
            ...(status === "interrupted" ? { reason: "user" } : {}),
          });
        }),
      executing: () => executing,
      askPermission: ({ action, resources, sessionID }) =>
        Effect.gen(function* () {
          const requestId = id("per");
          permissionReplies.set(requestId, yield* Deferred.make<Json>());
          yield* emit("permission.asked", {
            id: requestId,
            sessionID: sessionID ?? sessionId,
            action,
            resources,
            save: resources,
            source: { type: "tool", messageID: id("msg"), id: "call_1" },
          });
          return requestId;
        }),
      permissionReply: (requestId) =>
        Effect.suspend(() => {
          const reply = permissionReplies.get(requestId);
          return reply === undefined
            ? Effect.die(new Error(`No permission request ${requestId}`))
            : Deferred.await(reply);
        }),
      askForm: (question, sessionID) =>
        Effect.gen(function* () {
          const formId = id("frm");
          formOutcomes.set(formId, yield* Deferred.make<FormOutcome>());
          yield* emit("form.created", {
            form: {
              id: formId,
              sessionID: sessionID ?? sessionId,
              title: "Questions",
              metadata: { kind: "question" },
              fields: [
                {
                  key: "q0",
                  title: "Question",
                  description: question,
                  type: "string",
                  options: [],
                },
              ],
            },
          });
          return formId;
        }),
      formOutcome: (formId) =>
        Effect.suspend(() => {
          const outcome = formOutcomes.get(formId);
          return outcome === undefined
            ? Effect.die(new Error(`No form ${formId}`))
            : Deferred.await(outcome);
        }),
      exit: (code) => exit(code),
    };
    started.push(server);

    const terminate = exit(0).pipe(Effect.andThen(Deferred.await(exited)), Effect.asVoid);
    // The real server stops its process when the starter's scope closes.
    yield* Effect.addFinalizer(() => terminate);

    return {
      pid: process.pid,
      url: "http://127.0.0.1:4096",
      password: "scripted-password",
      request,
      events: Stream.fromQueue(events),
      exited: Deferred.await(exited),
      terminate,
    } satisfies OpenCodeServer;
  });

  return {
    factory,
    home,
    started,
    /** The newest server. */
    get latest(): ScriptedOpenCodeServer {
      const server = started.at(-1);
      if (server === undefined) throw new Error("The OpenCode driver has not started");
      return server;
    },
  };
};

/** The env the driver passes on to its adapter. */
export const OPENCODE_ENV = {
  REGENT_THREAD: "thread-1",
  REGENT_TOKEN: "token-1",
  REGENT_SOCKET: "/regent/daemon.sock",
};

/** The provider a contract row's bare model name runs under: OpenCode names a model with one. */
const CONTRACT_PROVIDER = "scripted";

export const scriptOpenCode = Effect.sync(() => {
  const servers = makeScriptedOpenCodeServers();
  const driver = makeOpenCodeDriver({
    server: servers.factory,
    adapter: { command: "/usr/bin/true", args: ["adapter"] },
  });
  const latest = () => servers.latest;
  const inputs = () => latest().inputs();
  const refOf = (item: InboxItem) => item.payload.metadata?.[REGENT_KEY] as string | undefined;
  /** Dies unless the server took an input with this ref. */
  const took = (ref: string) =>
    Effect.suspend(() => {
      const input = inputs().find((item) => refOf(item) === ref);
      return input === undefined
        ? Effect.die(new Error(`OpenCode never received ${ref}`))
        : Effect.succeed(input);
    });
  const nameOf = (model: OpenCodeModel | undefined) =>
    model === undefined
      ? undefined
      : model.providerID === CONTRACT_PROVIDER
        ? model.id
        : `${model.providerID}/${model.id}`;

  const scripted = {
    sessionRef: "ses_0f0000000000AAAAAAAAAAAAAA",
    servers,
    get server(): ScriptedOpenCodeServer {
      return latest();
    },
    start: (spec: Partial<StartSpec> = {}) => {
      // A contract row names a bare model; OpenCode needs its provider too.
      const model =
        spec.model !== undefined && !spec.model.includes("/")
          ? `${CONTRACT_PROVIDER}/${spec.model}`
          : spec.model;
      return driver.start({
        threadId: "thread-1",
        cwd: "/scripted/cwd",
        permissionMode: "manual",
        sessionRef: undefined,
        mustResume: false,
        launchArgs: [],
        ...spec,
        model: "model" in spec ? model : `${CONTRACT_PROVIDER}/model-1`,
        env: { ...OPENCODE_ENV, ...spec.env },
      });
    },
    seedSession: (sessionRef: string) =>
      Effect.sync(() => {
        servers.home.sessions.set(sessionRef, {
          id: sessionRef,
          model: undefined,
          permissions: [],
          inbox: [],
          messages: [{ id: "msg_seeded", type: "user", text: "Earlier." }],
        });
      }),
    loseSession: (sessionRef: string) =>
      Effect.sync(() => {
        servers.home.sessions.delete(sessionRef);
      }),
    defaultModel: (model: string) =>
      Effect.sync(() => {
        const [providerID = "", ...rest] = model.split("/");
        servers.home.defaultModel = { providerID, id: rest.join("/") };
      }),
    launched: Effect.sync(() => {
      const server = latest();
      const resumed = server.requests("GET /api/session/:id")[0];
      const created = server.requests("POST /api/session")[0];
      const switched = server.requests("POST /api/session/:id/model")[0];
      return {
        model: nameOf((created ?? switched)?.body?.["model"]),
        resumed: created === undefined ? resumed?.path.split("/")[3] : undefined,
        roleArgs: server.options.args.slice(
          0,
          server.options.args.length - buildServeArgs([]).length,
        ),
      };
    }),
    received: (count: number) =>
      Effect.gen(function* () {
        yield* latest().until(() => inputs().length >= count);
        const all = inputs();
        return {
          prompts: all
            .filter((input) => input.kind === "prompt")
            .map((input) => input.payload.text),
          steers: all.filter((input) => input.kind === "steer").map((input) => input.payload.text),
        };
      }),
    promptIds: Effect.sync(() => inputs().flatMap((input) => refOf(input) ?? [])),
    interrupts: Effect.sync(() => latest().requests("POST /api/session/:id/interrupt").length),
    harness: {
      answers: {
        refuseNext: Effect.sync(() =>
          latest().answerNext(["POST /api/session/:id/prompt"], () => ({
            status: 400,
            body: { name: "BadRequest", data: { message: "OpenCode refused the input" } },
          })),
        ),
        // Takes the input, and never answers, without blocking the server's later answers.
        withholdNext: Effect.sync(() =>
          latest().answerNext(["POST /api/session/:id/prompt"], (sent, builtIn) =>
            builtIn(sent).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      },
      // An execution starts, and the model reads the oldest prompt it has not read.
      beginTurn: Effect.gen(function* () {
        const server = latest();
        yield* server.startExecution;
        const waiting = server.session().inbox;
        const prompt = inputs().find(
          (input) => input.kind === "prompt" && waiting.some((item) => item.id === input.id),
        );
        if (prompt !== undefined) yield* server.deliver(prompt.id);
      }),
      endTurn: (finalText: string, promptRefs: ReadonlyArray<string>) =>
        Effect.forEach(promptRefs, took).pipe(
          Effect.andThen(latest().endExecution("succeeded", { text: finalText })),
        ),
      endInterruptedTurn: Effect.suspend(() => latest().endExecution("interrupted")),
      readSteer: (ref: string) =>
        took(ref).pipe(Effect.flatMap((input) => latest().deliver(input.id))),
      // A question tool's form: the driver cancels it, and its message is what the model reads.
      ask: (question: string) =>
        Effect.gen(function* () {
          const server = latest();
          const formId = yield* server.askForm(question);
          const outcome = yield* server.formOutcome(formId);
          return "cancelled" in outcome
            ? (outcome.cancelled ?? "")
            : String(Object.values(outcome.answer ?? {})[0] ?? "");
        }),
      exit: (code: number) => Effect.suspend(() => latest().exit(code)),
    },
  } satisfies ScriptedDriver & Record<string, unknown>;
  return scripted;
});
