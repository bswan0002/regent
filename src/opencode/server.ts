/**
 * One `opencode serve` process and the HTTP connection to it (ADR-0022). The daemon starts one
 * per OpenCode Thread, so an attached TUI can later join the same process as a second client
 * (`opencode --server <url> --session <id>`).
 *
 * Follows t3code's OpenCode v2 provider (`packages/provider-opencode/src/server/`, commit
 * 73c1866), MIT, see THIRD_PARTY_NOTICES.md:
 * - `OpenCodeRuntime.startOpenCodeServerProcess` (`:610-780`): `serve --hostname=127.0.0.1
 *   --port=<port>`, the config in `OPENCODE_CONFIG_CONTENT`, and readiness read off the
 *   `listening on http://…` line the server prints.
 * - `v2/OpenCode2Server.generatePassword` and `serverEnvironment` (`:40-57`): the server always
 *   requires a password, so regent makes one, keeps it in memory, and drops an inherited
 *   `OPENCODE_SERVER_PASSWORD`.
 * - `v2/OpenCode2Client` (`:150-200`): HTTP Basic auth as user `opencode`, encoded as UTF-8, and
 *   one subscription to `/api/event`, opened before any work because the stream is volatile. A
 *   stream silent for longer than its heartbeats is stuck, not idle (`SILENT_STREAM_TIMEOUT`).
 * Deviations, each with its reason:
 * - Port 0, read back from the printed URL, in place of t3code's free-port probe: OpenCode 2.4
 *   prints the port it bound, so no other process can take it between the probe and the bind.
 * - Effect's `HttpClient` and `Sse` without `@opencode/client`: regent calls a dozen endpoints
 *   and decodes each answer where it reads it, so a generated client and its schema pins would
 *   be all cost. Every event is passed on with its data untyped, as t3code's `undecodable` passes
 *   on the execution ends its schema cannot read.
 * - The process runs under `../headless/watchedProcess.ts`, as Codex's app-server does, so the
 *   daemon dying stops it.
 * - A stuck event stream stops the server: the driver reads turns only from it, so a process
 *   whose stream died is restarted on its next delivery rather than reconnected.
 */
import type * as Cause from "effect/Cause";
// @effect-diagnostics nodeBuiltinImport:off -- Random bytes for the server password.
import * as NodeCrypto from "node:crypto";
import * as Sse from "effect/encoding/Sse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { spawnWatched } from "../headless/watchedProcess.ts";

/** How long `serve` may take to print the URL it listens on. */
const LISTEN_TIMEOUT = Duration.seconds(30);
/** OpenCode sends a heartbeat comment every 10 to 20 seconds; longer silence is a stuck stream. */
const SILENT_STREAM_TIMEOUT = Duration.seconds(60);
/** How long one request may wait for its answer. */
const REQUEST_TIMEOUT = Duration.minutes(2);
/** OpenCode 2 accepts only HTTP Basic auth, always with this user name. */
const OPENCODE_USERNAME = "opencode";

export class OpenCodeError extends Schema.TaggedError<OpenCodeError>()("OpenCodeError", {
  operation: Schema.String,
  detail: Schema.String,
  /**
   * The HTTP status OpenCode answered with. Present: OpenCode answered, and refused. Absent: no
   * answer (the request failed in transit, or timed out), so its effect is unknown.
   */
  status: Schema.optionalKey(Schema.Number),
}) {
  override get message(): string {
    return `OpenCode could not ${this.operation}: ${this.detail}`;
  }
}

/** An event from `/api/event`, as OpenCode sends it: decoded where the driver reads it. */
export interface OpenCodeEvent {
  readonly type: string;
  readonly data: unknown;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface OpenCodeServerOptions {
  /** The `opencode` CLI. */
  readonly command: string;
  /** Arguments after `serve --hostname 127.0.0.1 --port 0`: a role's `[launch] args`. */
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  /** The launch env. The server's password and config are added to it. */
  readonly env: Readonly<Record<string, string>>;
  /** OpenCode's config for this server, as `OPENCODE_CONFIG_CONTENT` carries it. */
  readonly config: string;
}

export interface OpenCodeServer {
  readonly pid: number;
  /** The base URL, without credentials: `http://127.0.0.1:<port>`. */
  readonly url: string;
  readonly password: string;
  /** Sends a request, and answers with its JSON body (undefined for an empty one). */
  readonly request: (
    method: HttpMethod,
    path: string,
    body?: unknown,
  ) => Effect.Effect<unknown, OpenCodeError>;
  /**
   * Every event the server sends, from one subscription made before `start` returned. Ends when
   * the stream does: the process exited, or the stream went silent and the server was stopped.
   */
  readonly events: Stream.Stream<OpenCodeEvent>;
  /** The exit code, once the process has exited. */
  readonly exited: Effect.Effect<number | undefined>;
  /** Stops the process group and resolves once it is gone. */
  readonly terminate: Effect.Effect<void>;
}

/** The URL a TUI joins, with the password in it (`opencode --server <url>`). */
export const endpointUrl = (url: string, password: string): string => {
  const parsed = new URL(url);
  parsed.username = OPENCODE_USERNAME;
  parsed.password = password;
  return parsed.toString().replace(/\/$/, "");
};

/** OpenCode requires UTF-8 Basic credentials (t3code's `basicAuthorization`). */
const authorization = (password: string) =>
  `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${password}`, "utf8").toString("base64")}`;

/** The URL `serve` prints once it listens: `Server listening on http://127.0.0.1:53809`. */
export const listeningUrl = (output: string): string | undefined =>
  /listening on (https?:\/\/[^\s]+)/i.exec(output)?.[1];

/** The env `serve` runs with: the launch env, the password, and regent's config. */
export const serverEnv = (
  env: Readonly<Record<string, string>>,
  password: string,
  config: string,
): Record<string, string> => {
  // OPENCODE_PASSWORD wins over the 1.x OPENCODE_SERVER_PASSWORD; drop the inherited one.
  const { OPENCODE_SERVER_PASSWORD: _inherited, ...rest } = env;
  return { ...rest, OPENCODE_PASSWORD: password, OPENCODE_CONFIG_CONTENT: config };
};

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.String, data: Schema.optional(Schema.Unknown) }),
  ),
);

/** One SSE event's data as an OpenCode event. A frame this build cannot read is skipped. */
export const parseEventData = (data: string): ReadonlyArray<OpenCodeEvent> => {
  const decoded = decodeEvent(data);
  return Option.isSome(decoded) ? [{ type: decoded.value.type, data: decoded.value.data }] : [];
};

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * An HTTP client for a server at `url`: requests and the event subscription. Exported for tests,
 * which reach a server they did not start.
 */
export const makeHttpClient = (url: string, password: string) => {
  const client = Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    return HttpClient.mapRequest(http, (request) =>
      request.pipe(
        HttpClientRequest.prependUrl(url),
        HttpClientRequest.setHeader("authorization", authorization(password)),
      ),
    );
  });
  const isOpenCodeError = (error: unknown): error is OpenCodeError =>
    Predicate.isTagged(error, "OpenCodeError");
  const request = (
    method: HttpMethod,
    path: string,
    body?: unknown,
  ): Effect.Effect<unknown, OpenCodeError> => {
    const operation = `${method} ${path.split("?")[0]}`;
    const failed = (detail: string, status?: number) =>
      new OpenCodeError({ operation, detail, ...(status === undefined ? {} : { status }) });
    return Effect.gen(function* () {
      const http = yield* client;
      const base = HttpClientRequest.make(method)(path);
      const built = body === undefined ? base : yield* HttpClientRequest.bodyJson(base, body);
      const response = yield* http.execute(built);
      const text = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* failed(
          `HTTP ${response.status}${text.length === 0 ? "" : `: ${text.slice(0, 500)}`}`,
          response.status,
        );
      }
      if (text.length === 0) return undefined;
      // OpenCode took the request: an answer it cannot read leaves its effect unknown, so no status.
      return yield* decodeJson(text).pipe(Effect.mapError(() => failed("the answer is not JSON")));
    }).pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.mapError((error) => (isOpenCodeError(error) ? error : failed(describe(error)))),
    );
  };

  /**
   * Opens `/api/event` and resolves once the server accepted it, with its events. The stream fails
   * when it goes silent past the heartbeats, and ends when the server closes it.
   */
  const subscribe = Effect.fn("OpenCodeServer.subscribe")(function* () {
    const operation = "subscribe to events";
    const http = yield* client.pipe(Effect.provide(FetchHttpClient.layer));
    const response = yield* HttpClient.withScope(http)
      .get("/api/event", { headers: { accept: "text/event-stream" } })
      .pipe(Effect.mapError((cause) => new OpenCodeError({ operation, detail: describe(cause) })));
    if (response.status < 200 || response.status >= 300) {
      return yield* new OpenCodeError({
        operation,
        status: response.status,
        detail: `HTTP ${response.status}`,
      });
    }
    return response.stream.pipe(
      Stream.timeoutOrElse({
        duration: SILENT_STREAM_TIMEOUT,
        orElse: () =>
          Stream.fail(
            new OpenCodeError({
              operation: "read events",
              detail: `no event or heartbeat for ${Duration.format(SILENT_STREAM_TIMEOUT)}`,
            }),
          ),
      }),
      Stream.decodeText,
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.flatMap((event) => Stream.fromIterable(parseEventData(event.data))),
      Stream.mapError((cause) =>
        isOpenCodeError(cause)
          ? cause
          : new OpenCodeError({ operation: "read events", detail: describe(cause) }),
      ),
    );
  });

  return { request, subscribe };
};

/**
 * The server with a deadline on each request (`REQUEST_TIMEOUT`): no answer by then leaves the
 * request's effect unknown, so it fails without a status. The driver applies it to whichever
 * server it runs on, a test's scripted one too.
 */
export const withRequestTimeout = (server: OpenCodeServer): OpenCodeServer => ({
  ...server,
  request: (method, path, body) =>
    server.request(method, path, body).pipe(
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new OpenCodeError({
              operation: `${method} ${path.split("?")[0]}`,
              detail: `no answer within ${Duration.format(REQUEST_TIMEOUT)}`,
            }),
          ),
      }),
    ),
});

/** A fresh password, kept only in this daemon's memory and the endpoint it hands a TUI. */
const newPassword = () => NodeCrypto.randomBytes(32).toString("base64url");

export const startOpenCodeServer = Effect.fn("OpenCodeServer.start")(function* (
  options: OpenCodeServerOptions,
): Effect.fn.Return<OpenCodeServer, OpenCodeError, Scope.Scope> {
  const scope = yield* Effect.scope;
  const password = newPassword();
  const child = yield* spawnWatched({
    name: "regent-opencode",
    command: options.command,
    args: ["serve", "--hostname", "127.0.0.1", "--port", "0", ...options.args],
    cwd: options.cwd,
    env: serverEnv(options.env, password, options.config),
    grace: "2 seconds",
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OpenCodeError({
          operation: "start the server",
          detail: `could not spawn ${options.command}: ${cause.message}`,
        }),
    ),
  );
  const pid = child.pid;
  const exited = child.exited.pipe(Effect.map(({ code }) => code ?? undefined));

  // The URL is the first line `serve` prints; the rest of its output is drained, never logged: it
  // may hold prompts.
  const listening = yield* Deferred.make<string>();
  let printed = "";
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        if (Deferred.isDoneUnsafe(listening)) return Effect.void;
        printed = `${printed}${chunk}`.slice(-4096);
        const found = listeningUrl(printed);
        return found === undefined ? Effect.void : Deferred.succeed(listening, found);
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );
  let stderr = "";
  yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderr = `${stderr}${chunk}`.slice(-2048);
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );
  const exitedEarly = exited.pipe(
    Effect.flatMap((code) =>
      Effect.fail(
        new OpenCodeError({
          operation: "start the server",
          detail: `opencode serve exited with code ${code ?? "unknown"} before it listened${
            stderr.trim().length === 0 ? "" : `: ${stderr.trim()}`
          }`,
        }),
      ),
    ),
  );
  const url = yield* Effect.raceFirst(Deferred.await(listening), exitedEarly).pipe(
    Effect.timeoutOrElse({
      duration: LISTEN_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new OpenCodeError({
            operation: "start the server",
            detail: `opencode serve printed no URL within ${Duration.format(LISTEN_TIMEOUT)}`,
          }),
        ),
    }),
  );

  const client = makeHttpClient(url, password);
  const raw = yield* client.subscribe().pipe(
    Effect.timeoutOrElse({
      duration: LISTEN_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new OpenCodeError({
            operation: "subscribe to events",
            detail: `opencode serve accepted no event subscription within ${Duration.format(LISTEN_TIMEOUT)}`,
          }),
        ),
    }),
  );
  // Events go through a queue the server's scope owns, so the driver can read them after
  // `start` returns, and a stuck stream stops the server.
  const out = yield* Queue.unbounded<OpenCodeEvent, Cause.Done>();
  // The stream ending while the process runs is a stream lost too: the process stops, so the
  // events end with it as the driver port says.
  yield* raw.pipe(
    Stream.runForEach((event) => Queue.offer(out, event)),
    Effect.catch((error) =>
      Effect.logWarning("OpenCode's event stream failed; stopping its server", {
        pid,
        cause: error.message,
      }),
    ),
    Effect.andThen(child.terminate),
    Effect.ensuring(Queue.end(out)),
    Effect.forkIn(scope),
  );

  return {
    pid,
    url,
    password,
    request: client.request,
    events: Stream.fromQueue(out),
    exited,
    terminate: child.terminate,
  };
});
