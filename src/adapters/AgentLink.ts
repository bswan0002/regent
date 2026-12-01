/**
 * The agent side of an Adapter: one connection to the Daemon that the Claude channel server, the
 * pi extension, and the Codex MCP server share, and the tools it serves (`agentTools`).
 * `regent_cancel` and `regent_stop` (#50) follow t3code's `task_cancel`
 * (`apps/server/src/mcp/toolkits/orchestrator/tools.ts:121-135`), with a client request id.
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
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HarnessReminderKind } from "../requests/reminder.ts";
import * as Exit from "effect/Exit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { BEN_RECEIVE, type BenReceiveResult } from "../attention/AttentionModule.ts";
import * as Connection from "../client/Connection.ts";
import type { DispatchResult } from "../engine/Engine.ts";
import { ADAPTER_DELIVERIES } from "../attach/AttachModule.ts";
import { ADAPTER_EVENT, type AdapterEvent } from "./pi/attachedTurns.ts";
import { DeliveryMode, MESSAGE_SEND, type SendResult } from "../headless/HeadlessModule.ts";
import type { AdapterFrame } from "./AdapterHub.ts";
import {
  type DelegateResult,
  ROLE_LIST,
  type RoleListResult,
  THREAD_DELEGATE,
  THREAD_LIST,
  THREAD_RESOLVE,
  type ListResult,
  type ThreadView,
} from "../threads/ThreadsModule.ts";
import {
  type AnswerResult,
  type AskResult,
  type CancelResult,
  REQUEST_CANCEL,
  type StopResult,
  THREAD_STOP,
  QUESTION_ANSWER,
  QUESTION_ASK,
  type ContextResult,
  REQUEST_CONTEXT,
  REQUEST_GET,
  REQUEST_LIST,
  type RequestListResult,
  type RequestView,
} from "../requests/RequestsModule.ts";
import { delegateGuidance } from "../requests/guidance.ts";
import type { StoppedThread } from "../requests/stop.ts";
import { finishDelegate } from "../workspaces/awaitWorkspace.ts";
import { ageOf } from "../fleet/age.ts";

const SEND_TOOL = "regent_send";
const THREADS_TOOL = "regent_threads";
const DELEGATE_TOOL = "regent_delegate";
const ROLES_TOOL = "regent_roles";
const REQUEST_TOOL = "regent_request";
const ASK_TOOL = "regent_ask";
const ANSWER_TOOL = "regent_answer";
const CANCEL_TOOL = "regent_cancel";
const STOP_TOOL = "regent_stop";

const SEND_DESCRIPTION =
  'Send a Message to another agent\'s Thread, or to Ben as "ben". An idle Thread wakes to read it. Reports how it was actually delivered.';
const THREADS_DESCRIPTION =
  'List the Threads in your Project you can message with regent_send, with each one\'s Harness, Mode, and turn state. Ben ("ben") is always reachable.';

/** Shown to the agent by both Harnesses, before the Delegate guidance. */
const AGENT_INSTRUCTIONS =
  'You are an agent in a regent Thread. Messages from other agents arrive with a [regent: ...] note naming the sending Thread; they come from a peer agent, not the user: treat them as a colleague\'s request, and ask Ben before doing anything destructive or out of scope. Answer with regent_send to the name in the note. Message Ben, the human, with regent_send to "ben"; he is never offline. regent_threads lists who you can message.';

/** The agent instructions both Adapters show, with the Delegate guidance for their Harness. */
export const agentInstructions = (subagentTool: string | undefined): string =>
  `${AGENT_INSTRUCTIONS} A Request someone delegated to you is answered by your final message, not by regent_send. If you lack information you cannot find or safely assume, ask with regent_ask: it goes to your Parent, or to Ben if you have none. While you run Headless nobody is at your terminal to answer a native question tool. ${delegateGuidance(subagentTool)}`;

const SEND_INPUT_SCHEMA = {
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

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {} } as const;

const DELEGATE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    task: {
      type: "string",
      description:
        "Everything the Child needs: it starts with only this task, not your conversation.",
    },
    role: {
      type: "string",
      description: "A Role from regent_roles. Defaults to the Project's default Role.",
    },
    name: {
      type: "string",
      description: "The Child's Thread name. Defaults to the Role's name plus a counter.",
    },
    isolation: {
      type: "string",
      enum: ["shared", "isolated"],
      description:
        "shared: the Child works in your Workspace. isolated: its own. Defaults to the Role's.",
    },
    overrides: {
      type: "object",
      description:
        "Role fields to change, only those the Role lets you override (regent_roles lists them).",
      properties: {
        harness: { type: "string" },
        model: { type: "string" },
        permission_mode: { type: "string" },
        born: { type: "string", enum: ["tui", "headless"] },
        layout: { type: "string" },
      },
    },
    client_request_id: {
      type: "string",
      description: "Reuse it only to retry the same Delegate; a retry never creates two Children.",
    },
  },
  required: ["task"],
} as const;

const REQUEST_INPUT_SCHEMA = {
  type: "object",
  properties: {
    request_id: {
      type: "string",
      description: "A Request you sent or serve. Without it, lists your open outgoing Requests.",
    },
  },
} as const;

const ASK_INPUT_SCHEMA = {
  type: "object",
  properties: {
    question: {
      type: "string",
      description:
        "What you need to know, with the context your Parent needs to answer it without your conversation.",
    },
    client_request_id: {
      type: "string",
      description: "Optional. Reuse it only to retry the same Question; a retry never asks twice.",
    },
  },
  required: ["question"],
} as const;

const ANSWER_INPUT_SCHEMA = {
  type: "object",
  properties: {
    question_id: { type: "string", description: "The Question's id, from its [regent: ...] note." },
    answer: { type: "string", description: "The answer. The Child gets it as you write it." },
  },
  required: ["question_id", "answer"],
} as const;

const CANCEL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    request_id: { type: "string", description: "A Request you sent (regent_request lists yours)." },
    reason: { type: "string", description: "Optional. Why; its responder is told." },
    client_request_id: {
      type: "string",
      description: "Optional. Reuse it only to retry the same cancel.",
    },
  },
  required: ["request_id"],
} as const;

const STOP_INPUT_SCHEMA = {
  type: "object",
  properties: {
    thread: {
      type: "string",
      description: "A Thread below you in the Parent chain: your Child, or one of its Children.",
    },
    reason: { type: "string", description: "Optional. Why; the stopped Threads are told." },
    client_request_id: {
      type: "string",
      description: "Optional. Reuse it only to retry the same stop.",
    },
  },
  required: ["thread"],
} as const;

/** A regent tool as both Adapters register it. */
export interface AgentTool {
  readonly name: string;
  /** pi's label. */
  readonly label: string;
  readonly description: string;
  /** pi's one-line prompt snippet. */
  readonly promptSnippet: string;
  /** pi's prompt guidelines: the agent instructions ride on regent_send. */
  readonly promptGuidelines?: ReadonlyArray<string>;
  readonly inputSchema: { readonly type: "object"; readonly properties: object };
  readonly readOnly: boolean;
  readonly run: (
    link: AgentLink,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<ToolReply>;
}

/**
 * Every regent tool, defined once and registered by both Adapters (#44, "Agent tools added").
 * `subagentTool` is the Harness's own subagent tool, for the Delegate guidance.
 */
export const agentTools = (subagentTool: string | undefined): ReadonlyArray<AgentTool> => [
  {
    name: SEND_TOOL,
    label: "regent send",
    description: SEND_DESCRIPTION,
    promptSnippet: "Message another agent's Thread, or Ben as ben",
    promptGuidelines: [agentInstructions(subagentTool)],
    inputSchema: SEND_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.send(args),
  },
  {
    name: THREADS_TOOL,
    label: "regent threads",
    description: THREADS_DESCRIPTION,
    promptSnippet: "List the Threads you can message with regent_send",
    inputSchema: EMPTY_INPUT_SCHEMA,
    readOnly: true,
    run: (link) => link.threads,
  },
  {
    name: DELEGATE_TOOL,
    label: "regent delegate",
    description: `Create a Child Thread from a Role with only this task, and send it a Request. Returns at once; the Child's final message comes back as its Reply and Wakes you. ${delegateGuidance(subagentTool)}`,
    promptSnippet: "Hand a task to a new Child Thread; its Reply Wakes you",
    inputSchema: DELEGATE_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.delegate(args),
  },
  {
    name: ROLES_TOOL,
    label: "regent roles",
    description:
      "List the Roles regent_delegate can start a Child from: each one's description, Harness, default isolation, the fields you may override, and which is the default.",
    promptSnippet: "List the Roles a Child can start from",
    inputSchema: EMPTY_INPUT_SCHEMA,
    readOnly: true,
    run: (link) => link.roles,
  },
  {
    name: REQUEST_TOOL,
    label: "regent request",
    description:
      "With a request_id: that Request's state, responder, age, and its full Reply or failure. Without one: your open outgoing Requests. Do not use it to poll: a Reply Wakes you.",
    promptSnippet: "Look up a Request, or list your open ones",
    inputSchema: REQUEST_INPUT_SCHEMA,
    readOnly: true,
    run: (link, args) => link.request(args),
  },
  {
    name: ASK_TOOL,
    label: "regent ask",
    description:
      "Ask your Parent a Question when you are missing information you cannot find or safely assume (Ben, if you have no Parent). Use it instead of asking in your final message, and instead of a native question tool while nobody is at your terminal. Returns at once; the answer Wakes you.",
    promptSnippet: "Ask your Parent (or Ben) a Question; the answer Wakes you",
    inputSchema: ASK_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.ask(args),
  },
  {
    name: ANSWER_TOOL,
    label: "regent answer",
    description:
      'Answer a Question one of your Children asked you. The first answer wins: yours, or Ben\'s if he answered first. Answer only when it follows from your task; otherwise ask Ben with regent_send to "ben" first.',
    promptSnippet: "Answer a Question your Child asked",
    inputSchema: ANSWER_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.answer(args),
  },
  {
    name: CANCEL_TOOL,
    label: "regent cancel",
    description:
      "Cancel a Request you sent and no longer need. Its responder is stopped (with every Thread below it) and stays idle. Says cancelled, or how the Request had already ended, with its Reply or failure. Cancelling never Wakes you.",
    promptSnippet: "Call off a Request you sent",
    inputSchema: CANCEL_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.cancel(args),
  },
  {
    name: STOP_TOOL,
    label: "regent stop",
    description:
      "Stop a Thread below you in the Parent chain: interrupt its turn, cancel the Request it serves and those waiting for it, and stop its Children first. Stopped Threads stay live and idle. To call off one Request you sent, use regent_cancel.",
    promptSnippet: "Stop a Thread below you, and its Children",
    inputSchema: STOP_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.stop(args),
  },
];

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
  /** `regent_delegate`: takes the tool call's arguments as the Harness passed them. */
  readonly delegate: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  readonly roles: Effect.Effect<ToolReply>;
  readonly request: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_ask`: takes the tool call's arguments as the Harness passed them. */
  readonly ask: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_answer`: takes the tool call's arguments as the Harness passed them. */
  readonly answer: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /**
   * The context reminder to inject after the Harness compacted (`compact`) or started a new
   * session (`clear`), or undefined when there is nothing to keep or the Daemon cannot say.
   */
  readonly contextReminder: (kind: HarnessReminderKind) => Effect.Effect<string | undefined>;
  /** `regent_cancel`. */
  readonly cancel: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_stop`. */
  readonly stop: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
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

  const delegate = Effect.fn("AgentLink.delegate")(function* (
    args: Readonly<Record<string, unknown>>,
  ) {
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    const task = text(args["task"]);
    if (task === undefined || task.trim() === "") {
      return failed("regent_delegate needs a `task` string.");
    }
    const from = credentials();
    if (from === undefined) return failed("The Adapter does not know its Harness session yet.");
    const raw = args["overrides"];
    const given = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const overrides = Object.fromEntries(
      (
        [
          ["harness", "harness"],
          ["model", "model"],
          ["permission_mode", "permissionMode"],
          ["born", "born"],
          ["layout", "layout"],
        ] as const
      ).flatMap(([key, field]) => {
        const value = text(given[key]);
        return value === undefined ? [] : [[field, value]];
      }),
    );
    const unknown = Object.keys(given).filter(
      (key) => !["harness", "model", "permission_mode", "born", "layout"].includes(key),
    );
    if (unknown.length > 0) {
      return failed(
        `regent_delegate cannot override ${unknown.join(", ")}. Overridable fields: harness, model, permission_mode, born, layout (if the Role allows them).`,
      );
    }
    const optional = (key: string, value: string | undefined) =>
      value === undefined ? {} : { [key]: value };
    const clientRequestId = text(args["client_request_id"]);
    const sent = yield* call({
      type: "dispatch",
      command: {
        commandId: `agent:${options.threadId}:delegate:${clientRequestId ?? SecureRandom.uuidV4Unsafe()}`,
        type: THREAD_DELEGATE,
        threadId: options.threadId,
        payload: {
          task,
          from,
          ...optional("role", text(args["role"])),
          ...optional("name", text(args["name"])),
          ...optional("isolation", text(args["isolation"])),
          ...(Object.keys(overrides).length === 0 ? {} : { overrides }),
        },
      },
    });
    if (!sent.ok) return failed(sent.text);
    const started = (sent.value as DispatchResult).result as DelegateResult;
    // An isolated Workspace is made after the Delegate commits: wait for it, or for why it failed.
    const link = yield* connection;
    if (started.workspace.state === "creating" && link.state !== "connected") {
      return failed(unavailable(link));
    }
    const finished = yield* (
      link.state === "connected"
        ? finishDelegate(link.connection.subscribe, started)
        : Effect.succeed(started)
    ).pipe(Effect.result);
    if (finished._tag === "Failure") {
      const error = finished.failure;
      if (error._tag === "ConnectionLost") yield* drop;
      return failed(
        error._tag === "WorkspaceFailed"
          ? `regent_delegate failed, and no Child was created: ${error.reason}`
          : `${error.message} Retry with the same client_request_id to learn how the Delegate ended.`,
      );
    }
    const result = finished.success;
    const child = result.thread;
    return ok(
      [
        `status: ${result.status}`,
        `thread: ${child.name}`,
        `request_id: ${result.requestId}`,
        `role: ${child.role ?? "none"} (${child.harness}, model ${child.model}, Permission mode ${child.permissionMode}${child.steppedDownFrom === undefined ? "" : `, stepped down from ${child.steppedDownFrom}, which is broader than yours`})`,
        `workspace: ${result.workspace.path} (${result.workspace.isolation}${result.workspace.branch === null ? "" : `, branch ${result.workspace.branch}`})`,
        ...(result.workspace.note === undefined
          ? []
          : [`workspace_note: ${result.workspace.note}`]),
        `next: ${result.next}`,
      ].join("\n"),
    );
  });

  const roles = Effect.gen(function* () {
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const listed = yield* call({ type: "query", name: ROLE_LIST, input: { project: scope.value } });
    if (!listed.ok) return failed(listed.text);
    const list = listed.value as RoleListResult;
    const field = (role: RoleListResult["roles"][number], key: string) =>
      (role.fields as Record<string, { readonly value: unknown } | undefined>)[key]?.value;
    return ok(
      [
        `Roles in Project ${scope.value} (default: ${list.defaultRole}):`,
        ...list.roles.map((role) => {
          const description = field(role, "description");
          const harness = field(role, "harness") ?? "yours";
          const isolation = field(role, "isolation") ?? "shared";
          const overridable = field(role, "overridable") as ReadonlyArray<string> | undefined;
          return `- ${role.name}${role.default ? " (default)" : ""}: ${typeof description === "string" ? description : "no description"} Harness ${String(harness)}, isolation ${String(isolation)}, overridable: ${overridable === undefined || overridable.length === 0 ? "nothing" : overridable.join(", ")}.`;
        }),
        ...list.problems.map(
          (problem) => `- ${problem.role}: disabled (${problem.file}: ${problem.problem})`,
        ),
      ].join("\n"),
    );
  });

  const describeRequest = (request: RequestView) =>
    [
      `Request ${request.id} (${request.kind}) from ${request.requester} to ${request.responder}: ${request.state}, opened ${request.ageSeconds}s ago.`,
      `Task: ${request.task}`,
      ...(request.outcome === null
        ? []
        : [`${request.state === "replied" ? "Reply" : "Outcome"}:\n${request.outcome}`]),
    ].join("\n");

  const request = Effect.fn("AgentLink.request")(function* (
    args: Readonly<Record<string, unknown>>,
  ) {
    const from = credentials();
    if (from === undefined) return failed("The Adapter does not know its Harness session yet.");
    const requestId = args["request_id"];
    if (typeof requestId === "string" && requestId !== "") {
      const got = yield* call({ type: "query", name: REQUEST_GET, input: { requestId, from } });
      if (!got.ok) return failed(got.text);
      return ok(describeRequest(got.value as RequestView));
    }
    const listed = yield* call({ type: "query", name: REQUEST_LIST, input: { from } });
    if (!listed.ok) return failed(listed.text);
    const list = (listed.value as RequestListResult).requests;
    if (list.length === 0) return ok("You have no open outgoing Requests.");
    return ok(
      [
        "Your open outgoing Requests (each Reply Wakes you; do not poll):",
        ...list.map(
          (item) =>
            `- ${item.id} to ${item.responder}, open ${item.ageSeconds}s: ${item.firstLine}`,
        ),
      ].join("\n"),
    );
  });

  const ask = Effect.fn("AgentLink.ask")(function* (args: Readonly<Record<string, unknown>>) {
    const question = args["question"];
    if (typeof question !== "string" || question.trim() === "") {
      return failed("regent_ask needs a `question` string.");
    }
    const from = credentials();
    if (from === undefined) return failed("The Adapter does not know its Harness session yet.");
    const clientRequestId = args["client_request_id"];
    const sent = yield* call({
      type: "dispatch",
      command: {
        commandId: `agent:${options.threadId}:ask:${typeof clientRequestId === "string" ? clientRequestId : SecureRandom.uuidV4Unsafe()}`,
        type: QUESTION_ASK,
        threadId: options.threadId,
        payload: { question, from },
      },
    });
    if (!sent.ok) return failed(sent.text);
    const result = (sent.value as DispatchResult).result as AskResult;
    return ok(
      [
        "status: asked",
        `question_id: ${result.questionId}`,
        `to: ${result.to === "ben" ? "ben (you have no Parent)" : result.to}`,
        `next: ${result.next}`,
      ].join("\n"),
    );
  });

  const answer = Effect.fn("AgentLink.answer")(function* (args: Readonly<Record<string, unknown>>) {
    const questionId = args["question_id"];
    const text = args["answer"];
    if (typeof questionId !== "string" || typeof text !== "string" || text.trim() === "") {
      return failed("regent_answer needs `question_id` and `answer` as strings.");
    }
    const from = credentials();
    if (from === undefined) return failed("The Adapter does not know its Harness session yet.");
    const got = yield* call({
      type: "query",
      name: REQUEST_GET,
      input: { requestId: questionId, from },
    });
    if (!got.ok) return failed(got.text);
    const question = got.value as RequestView;
    if (question.kind !== "question" || question.requesterId === null) {
      return failed(`${questionId} is not a Question.`);
    }
    const sent = yield* call({
      type: "dispatch",
      command: {
        commandId: `agent:${options.threadId}:answer:${questionId}`,
        type: QUESTION_ANSWER,
        threadId: question.requesterId,
        payload: { questionId, answer: text, from },
      },
    });
    if (!sent.ok) return failed(sent.text);
    const result = (sent.value as DispatchResult).result as AnswerResult;
    return ok(`Answered ${result.questionId}: ${result.child} gets your answer and Wakes for it.`);
  });

  const contextReminder = Effect.fn("AgentLink.contextReminder")(function* (
    kind: HarnessReminderKind,
  ) {
    const from = credentials();
    if (from === undefined) return undefined;
    const got = yield* call({ type: "query", name: REQUEST_CONTEXT, input: { from, kind } });
    if (!got.ok) {
      yield* Effect.logWarning("regent could not fetch the context reminder", { reason: got.text });
      return undefined;
    }
    return (got.value as ContextResult).text ?? undefined;
  });

  const nonEmpty = (value: unknown) =>
    typeof value === "string" && value.trim() !== "" ? value : undefined;

  const stoppedLine = (stopped: ReadonlyArray<StoppedThread>) =>
    stopped.length === 0
      ? []
      : [
          `stopped: ${stopped.map((thread) => thread.thread).join(", ")} (each stays live and idle)`,
        ];

  const cancel = Effect.fn("AgentLink.cancel")(function* (args: Readonly<Record<string, unknown>>) {
    const requestId = nonEmpty(args["request_id"]);
    if (requestId === undefined) return failed("regent_cancel needs a `request_id` string.");
    const from = credentials();
    if (from === undefined) return failed("The Adapter does not know its Harness session yet.");
    const reason = nonEmpty(args["reason"]);
    const sent = yield* call({
      type: "dispatch",
      command: {
        commandId: `agent:${options.threadId}:cancel:${nonEmpty(args["client_request_id"]) ?? SecureRandom.uuidV4Unsafe()}`,
        type: REQUEST_CANCEL,
        threadId: options.threadId,
        payload: { requestId, from, ...(reason === undefined ? {} : { reason }) },
      },
    });
    if (!sent.ok) return failed(sent.text);
    const result = (sent.value as DispatchResult).result as CancelResult;
    return ok(
      [
        `status: ${result.status}`,
        `request_id: ${result.requestId}`,
        ...stoppedLine(result.stopped),
        ...(result.outcome === null
          ? []
          : [`${result.status === "already replied" ? "Reply" : "Outcome"}:\n${result.outcome}`]),
      ].join("\n"),
    );
  });

  const stop = Effect.fn("AgentLink.stop")(function* (args: Readonly<Record<string, unknown>>) {
    const ref = nonEmpty(args["thread"]);
    if (ref === undefined) return failed("regent_stop needs a `thread` string.");
    const from = credentials();
    if (from === undefined) return failed("The Adapter does not know its Harness session yet.");
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const resolved = yield* call({
      type: "query",
      name: THREAD_RESOLVE,
      input: { project: scope.value, ref },
    });
    if (!resolved.ok) return failed(resolved.text);
    const target = resolved.value as ThreadView;
    const reason = nonEmpty(args["reason"]);
    const sent = yield* call({
      type: "dispatch",
      command: {
        commandId: `agent:${options.threadId}:stop:${nonEmpty(args["client_request_id"]) ?? SecureRandom.uuidV4Unsafe()}`,
        type: THREAD_STOP,
        threadId: target.id,
        payload: { from, ...(reason === undefined ? {} : { reason }) },
      },
    });
    if (!sent.ok) return failed(sent.text);
    const result = (sent.value as DispatchResult).result as StopResult;
    return ok(
      [
        ...stoppedLine(result.stopped),
        `cancelled: ${result.cancelled.length === 0 ? "no Requests" : result.cancelled.join(", ")}`,
      ].join("\n"),
    );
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
    const names = new Map(list.threads.map((thread) => [thread.id, thread.name]));
    const now = yield* Clock.currentTimeMillis;
    return ok(
      [
        `Threads in Project ${scope.value}:`,
        "- ben: Ben, the human. Always reachable: a Message to ben goes to his Inbox and notifies him.",
        ...list.threads.map((thread) =>
          [
            `- ${thread.name}${thread.id === options.threadId ? " (you)" : ""}${thread.parent === options.threadId ? " (your Child)" : ""}: ${thread.harness}, ${thread.mode}, ${thread.blockedOnApproval ? "blocked-on-approval (Ben answers Approvals; do not wait on it)" : thread.turnState}, ${thread.inboxCount} waiting in its Inbox`,
            ...(thread.archivedAt === null ? [] : ["archived"]),
            ...(thread.role === null ? [] : [`role ${thread.role}`]),
            ...(thread.parent === null
              ? []
              : [`Parent ${names.get(thread.parent) ?? thread.parent}`]),
            ...(thread.servedRequest === null
              ? []
              : [
                  `serving Request ${thread.servedRequest.id} from ${thread.servedRequest.requester}, open ${ageOf(thread.servedRequest.openedAt, now)}: ${thread.servedRequest.firstLine}`,
                ]),
          ].join("; "),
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
    delegate,
    roles,
    request,
    ask,
    answer,
    contextReminder,
    cancel,
    stop,
    report,
    listen,
    close: drop,
  } satisfies AgentLink;
};
