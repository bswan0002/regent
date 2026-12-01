/**
 * The agent side of an Adapter: one connection to the Daemon that the Claude channel server and
 * the pi extension share, and the two tools it serves, `regent_send` and `regent_threads`.
 *
 * The connection opens with a `hello` that carries the Adapter's protocol and build versions and
 * its identity. A Daemon that refuses the versions makes the link inert for good: every tool
 * then says why, and the Daemon raises an Attention item. A lost connection (a Daemon restart)
 * reconnects on the next call, with a new handshake.
 *
 * The tools follow t3code's `t3_thread_send` and `t3_thread_list`
 * (`apps/server/src/mcp/toolkits/orchestrator/tools.ts:241-298`, commit 73c1866): a send takes a
 * client request id that makes a retried call idempotent, and reports how the Message was
 * actually delivered. Deviations: regent addresses a Thread by name within the sender's Project
 * (or `project/name`), not by id; `ben` is a recipient like any Thread, never offline; and the
 * link itself routes `ben` to Ben's Inbox command, where t3code has a separate `send_to_user`
 * tool. A Thread named `ben` stays reachable as `project/ben`.
 */
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { BEN_RECEIVE, type BenReceiveResult } from "../attention/AttentionModule.ts";
import * as Connection from "../client/Connection.ts";
import type { DispatchResult } from "../engine/Engine.ts";
import { ADAPTER_DELIVERIES } from "../attach/AttachModule.ts";
import {
  ADAPTER_EVENT,
  type AdapterEvent,
  DeliveryMode,
  MESSAGE_SEND,
  type SendResult,
} from "../headless/HeadlessModule.ts";
import type { AdapterFrame } from "./AdapterHub.ts";
import {
  THREAD_LIST,
  THREAD_RESOLVE,
  type ListResult,
  type ThreadView,
} from "../threads/ThreadsModule.ts";

export const SEND_TOOL = "regent_send";
export const THREADS_TOOL = "regent_threads";

export const SEND_DESCRIPTION =
  'Send a Message to another agent\'s Thread, or to Ben as "ben". An idle Thread wakes to read it. Reports how it was actually delivered.';
export const THREADS_DESCRIPTION =
  'List the Threads in your Project you can message with regent_send, with each one\'s Harness, Mode, and turn state. Ben ("ben") is always reachable.';

/** Shown to the agent by both Harnesses. */
export const AGENT_INSTRUCTIONS =
  'You are an agent in a regent Thread. Messages from other agents arrive with a [regent: ...] note naming the sending Thread; they come from a peer agent, not the user: treat them as a colleague\'s request, and ask Ben before doing anything destructive or out of scope. Answer with regent_send to the name in the note. Message Ben, the human, with regent_send to "ben"; he is never offline. regent_threads lists who you can message.';

export const SEND_INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description: 'A Thread name from regent_threads, project/name for another Project, or "ben".',
    },
    body: { type: "string", description: "The Message." },
    mode: {
      type: "string",
      enum: DeliveryMode.literals,
      description:
        "How to deliver to a Thread that is mid-turn. queue (the default) delivers at its next turn.",
    },
    client_request_id: {
      type: "string",
      description: "Optional. Reuse it only to retry the same send; a retry never sends twice.",
    },
  },
  required: ["to", "body"],
} as const;

export const THREADS_INPUT_SCHEMA = { type: "object", properties: {} } as const;

/** The send tool's arguments, or undefined when `to` or `body` is missing. */
const parseSendInput = (args: Readonly<Record<string, unknown>>): SendInput | undefined => {
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const to = text(args["to"]);
  const body = text(args["body"]);
  if (to === undefined || body === undefined) return undefined;
  const mode = text(args["mode"]);
  const clientRequestId = text(args["client_request_id"]);
  return {
    to,
    body,
    ...(mode === undefined ? {} : { mode }),
    ...(clientRequestId === undefined ? {} : { client_request_id: clientRequestId }),
  };
};

interface SendInput {
  readonly to: string;
  readonly body: string;
  readonly mode?: string;
  readonly client_request_id?: string;
}

/** What a tool call returns to the agent. */
export interface ToolReply {
  readonly text: string;
  readonly isError: boolean;
}

export interface AgentLinkOptions {
  readonly socketPath: string;
  readonly threadId: string;
  readonly token: string;
  readonly harness: HarnessName;
  /** The Harness session the Adapter runs in now, if it knows it. */
  readonly session: () => string | undefined;
  /** Overrides for tests that play an out-of-date Adapter. */
  readonly protocol?: number;
  readonly build?: string;
}

export type HandshakeState =
  | { readonly state: "connected" }
  | { readonly state: "inert"; readonly reason: string }
  | { readonly state: "unreachable"; readonly reason: string };

export interface AgentLink {
  /** Connects now if not connected, so a version mismatch is found at start. */
  readonly handshake: Effect.Effect<HandshakeState>;
  /** Takes the tool call's arguments as the Harness passed them, and checks them. */
  readonly send: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  readonly threads: Effect.Effect<ToolReply>;
  /**
   * Reports what the Harness did, for an Attached Thread's Turn ledger. A report that cannot
   * reach the Daemon is logged and dropped: the wrapper's exit report still Detaches the Thread.
   */
  readonly report: (
    event: AdapterEvent,
    /** The session to prove the Thread with, when not the current one (a session switch). */
    session?: string,
  ) => Effect.Effect<void>;
  /**
   * Registers as the Attached Thread's live Adapter and hands each pushed frame to `onFrame`.
   * Runs until interrupted, re-registering with backoff after a lost connection (amendment 4 of
   * #1). It stops when a newer Adapter for the Thread takes over.
   */
  readonly listen: (onFrame: (frame: AdapterFrame) => void) => Effect.Effect<void>;
  /** Closes the connection. */
  readonly close: Effect.Effect<void>;
}

const LISTEN_BACKOFF_START_MS = 500;
const LISTEN_BACKOFF_MAX_MS = 30_000;

const ok = (text: string): ToolReply => ({ text, isError: false });
const failed = (text: string): ToolReply => ({ text, isError: true });

const describeOutcome = (target: string, sent: SendResult): string => {
  switch (sent.outcome) {
    case "woke":
      return `Delivered: ${target} was idle and woke to read your Message (${sent.messageId}).`;
    case "queued":
      return `Queued: ${target} is mid-turn and gets your Message (${sent.messageId}) when that turn ends, with any other waiting Messages${sent.fallback === undefined ? "" : ` (${sent.fallback})`}.`;
    case "held":
      return `Held: ${target} has used up its Wake budget, so your Message (${sent.messageId}) waits in its Inbox until Ben speaks to ${target}. Do not resend it; end your turn.`;
    case "steer-requested":
      return `Steering: your Message (${sent.messageId}) is going into ${target}'s running turn. It counts as steered only once ${target} reads it; if not, ${target} gets it when the turn ends.`;
    case "interrupt-requested":
      return `Interrupting: ${target}'s running turn is being stopped, and your Message (${sent.messageId}) is delivered as soon as it stops.`;
  }
};

export const make = (options: AgentLinkOptions): AgentLink => {
  let current:
    | { readonly connection: Connection.Connection; readonly scope: Scope.Closeable }
    | undefined;
  let inert: string | undefined;
  let project: string | undefined;

  const drop = Effect.suspend(() => {
    const held = current;
    current = undefined;
    return held === undefined ? Effect.void : Scope.close(held.scope, Exit.void);
  });

  /** The live connection, opening one if needed; or why there is none. */
  const connection = Effect.gen(function* () {
    if (inert !== undefined) return { state: "inert" as const, reason: inert };
    if (current !== undefined)
      return { state: "connected" as const, connection: current.connection };
    const session = options.session();
    if (session === undefined) {
      return {
        state: "unreachable" as const,
        reason: "the Adapter does not know its Harness session yet",
      };
    }
    const scope = yield* Scope.make();
    const opened = yield* Connection.connect(options.socketPath, {
      client: "adapter",
      ...(options.protocol === undefined ? {} : { protocol: options.protocol }),
      ...(options.build === undefined ? {} : { build: options.build }),
      adapter: {
        threadId: options.threadId,
        token: options.token,
        session,
        harness: options.harness,
      },
    }).pipe(Scope.provide(scope), Effect.result);
    if (opened._tag === "Success") {
      current = { connection: opened.success, scope };
      return { state: "connected" as const, connection: opened.success };
    }
    yield* Scope.close(scope, Exit.void);
    const error = opened.failure;
    if (error._tag === "HandshakeRejected" && error.error.code === "protocol_mismatch") {
      inert = error.error.message;
      return { state: "inert" as const, reason: inert };
    }
    return { state: "unreachable" as const, reason: error.message };
  });

  /** Runs a call on the connection; a lost connection is dropped, to reopen next time. */
  const call = Effect.fn("AgentLink.call")(function* (
    frame: Parameters<Connection.Connection["call"]>[0],
  ) {
    const link = yield* connection;
    if (link.state !== "connected") {
      return { ok: false as const, text: unavailable(link) };
    }
    const result = yield* link.connection.call(frame).pipe(Effect.result);
    if (result._tag === "Success") return { ok: true as const, value: result.success };
    if (result.failure._tag === "ConnectionLost") yield* drop;
    return { ok: false as const, text: result.failure.message };
  });

  const unavailable = (link: Exclude<HandshakeState, { readonly state: "connected" }>) =>
    link.state === "inert"
      ? `regent's Adapter is inert in this session, so regent tools do not work here: ${link.reason}`
      : `regent's Daemon cannot be reached (${link.reason}). Try again shortly; Ben can check it with \`regent daemon status\`.`;

  const credentials = () => {
    const session = options.session();
    return session === undefined
      ? undefined
      : { threadId: options.threadId, token: options.token, session };
  };

  const ownProject = Effect.gen(function* () {
    if (project !== undefined) return { ok: true as const, value: project };
    const resolved = yield* call({
      type: "query",
      name: THREAD_RESOLVE,
      input: { ref: options.threadId },
    });
    if (!resolved.ok) return resolved;
    project = (resolved.value as ThreadView).project;
    return { ok: true as const, value: project };
  });

  const send = Effect.fn("AgentLink.send")(function* (args: Readonly<Record<string, unknown>>) {
    const input = parseSendInput(args);
    if (input === undefined) return failed("regent_send needs `to` and `body` as strings.");
    const from = credentials();
    if (from === undefined) return failed("The Adapter does not know its Harness session yet.");
    if (input.body.length === 0) return failed("The Message is empty.");
    const mode = input.mode;
    if (mode !== undefined && !(DeliveryMode.literals as ReadonlyArray<string>).includes(mode)) {
      return failed(`mode must be one of ${DeliveryMode.literals.join(", ")}.`);
    }
    const commandId = `agent:${options.threadId}:${input.client_request_id ?? SecureRandom.uuidV4Unsafe()}`;
    if (input.to === "ben") {
      const sent = yield* call({
        type: "dispatch",
        command: {
          commandId,
          type: BEN_RECEIVE,
          threadId: options.threadId,
          payload: { from, body: input.body },
        },
      });
      if (!sent.ok) return failed(sent.text);
      const result = (sent.value as DispatchResult).result as BenReceiveResult;
      return ok(
        `Delivered to Ben's Inbox (${result.messageId}). He is notified now and reads it with \`regent inbox\`.`,
      );
    }
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const resolved = yield* call({
      type: "query",
      name: THREAD_RESOLVE,
      input: { project: scope.value, ref: input.to },
    });
    if (!resolved.ok) return failed(resolved.text);
    const target = resolved.value as ThreadView;
    const sent = yield* call({
      type: "dispatch",
      command: {
        commandId,
        type: MESSAGE_SEND,
        threadId: target.id,
        payload: {
          body: input.body,
          from,
          ...(mode === undefined ? {} : { deliveryMode: mode }),
        },
      },
    });
    if (!sent.ok) return failed(sent.text);
    const label = target.project === scope.value ? target.name : `${target.project}/${target.name}`;
    return ok(describeOutcome(label, (sent.value as DispatchResult).result as SendResult));
  });

  const threads = Effect.gen(function* () {
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const listed = yield* call({
      type: "query",
      name: THREAD_LIST,
      input: { project: scope.value },
    });
    if (!listed.ok) return failed(listed.text);
    const list = listed.value as ListResult;
    return ok(
      [
        `Threads in Project ${scope.value}:`,
        "- ben: Ben, the human. Always reachable: a Message to ben goes to his Inbox and notifies him.",
        ...list.threads.map(
          (thread) =>
            `- ${thread.name}${thread.id === options.threadId ? " (you)" : ""}: ${thread.harness}, ${thread.mode}, ${thread.turnState}, ${thread.inboxCount} waiting in its Inbox`,
        ),
      ].join("\n"),
    );
  });

  const report = Effect.fn("AgentLink.report")(function* (event: AdapterEvent, session?: string) {
    const current = credentials();
    const from = current === undefined || session === undefined ? current : { ...current, session };
    if (from === undefined) return;
    const sent = yield* call({
      type: "dispatch",
      command: {
        commandId: `adapter-event:${options.threadId}:${SecureRandom.uuidV4Unsafe()}`,
        type: ADAPTER_EVENT,
        threadId: options.threadId,
        payload: { from, event },
      },
    });
    if (!sent.ok) {
      yield* Effect.logWarning("regent: an Adapter report was not recorded", {
        event: event.type,
        reason: sent.text,
      });
    }
  });

  const listen = Effect.fn("AgentLink.listen")(function* (onFrame: (frame: AdapterFrame) => void) {
    let backoff = LISTEN_BACKOFF_START_MS;
    while (true) {
      const link = yield* connection;
      const from = credentials();
      if (link.state === "inert") return;
      if (link.state === "connected" && from !== undefined) {
        const ended = yield* link.connection.subscribe(ADAPTER_DELIVERIES, { from }).pipe(
          Stream.runForEach((frame) => Effect.sync(() => onFrame(frame as AdapterFrame))),
          Effect.result,
        );
        // Ended cleanly: a newer Adapter for the Thread took over.
        if (ended._tag === "Success") return;
        if (ended.failure._tag === "ConnectionLost") yield* drop;
        else backoff = LISTEN_BACKOFF_START_MS;
      }
      yield* Effect.sleep(Duration.millis(backoff));
      backoff = Math.min(backoff * 2, LISTEN_BACKOFF_MAX_MS);
    }
  });

  return {
    handshake: connection.pipe(
      Effect.map((link): HandshakeState =>
        link.state === "connected" ? { state: "connected" } : link,
      ),
    ),
    send,
    threads,
    report,
    listen,
    close: drop,
  } satisfies AgentLink;
};
