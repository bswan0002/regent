/**
 * The agent side of an adapter: one connection to the daemon that the Claude channel server, the
 * pi extension, and the Codex MCP server share, and the tools it serves (`agentTools`).
 * `regent_cancel` and `regent_stop` (#50) follow t3code's `task_cancel`
 * (`apps/server/src/mcp/toolkits/orchestrator/tools.ts:121-135`), with a client request id.
 * `regent_fail` (#389) has no t3code counterpart, since t3code fails a task only when its run
 * fails; Orchestmux's `done --failed` is the precedent (ADR-0006, "Amendment: a responder can
 * fail its Request").
 *
 * The connection opens with a `hello` that carries the adapter's protocol and build versions and
 * its identity. A daemon that refuses the versions makes the link inert for good: every tool
 * then says why, and the daemon raises an attention item. A lost connection (a daemon restart)
 * reconnects on the next call, with a new handshake.
 *
 * The tools follow t3code's `t3_thread_send` and `t3_thread_list`
 * (`apps/server/src/mcp/toolkits/orchestrator/tools.ts:241-298`, commit 73c1866): a send takes a
 * client request id that makes a retried call idempotent, and reports how the Message was
 * actually delivered. Deviations: regent addresses a Thread by name within the sender's project
 * (or `project:name`), not by id; `human` is a recipient like any Thread, never offline; and the
 * link itself routes `human` to the user's inbox command, where t3code has a separate `send_to_user`
 * tool. A Thread named `human` stays reachable as `project:human`.
 */
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HarnessReminderKind } from "../requests/reminder.ts";
import * as Exit from "effect/Exit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Connection from "../client/Connection.ts";
import * as DaemonClient from "../client/DaemonClient.ts";
import * as Verbs from "../client/Verbs.ts";
import { AdapterDeliveries } from "../attach/operations.ts";
import { type AdapterEvent, AdapterEventReport } from "./adapterEvent.ts";
import {
  DeliveryMode,
  isDeliveryMode,
  type JoinTaken,
  parseAfter,
  type SendResult,
} from "../headless/operations.ts";
import type { AdapterFrame } from "./AdapterHub.ts";
import type { StartSpec } from "../headless/Driver.ts";
import { parseCreateArgs, RoleList, ThreadList } from "../threads/operations.ts";
import {
  QuestionAsk,
  RequestCancel,
  RequestContext,
  RequestFail,
  type BatchCancelResult,
  type BatchView,
  type RequestView,
  type StoppedThread,
} from "../requests/operations.ts";
import { createGuidance } from "../requests/guidance.ts";
import { ageOf } from "../fleet/age.ts";
import { isArchived } from "../fleet/scope.ts";
import { modelLabel, nameSeenFrom, scopePhrase } from "../threads/vocabulary.ts";
import { WaitCancel, WaitStart } from "../waits/operations.ts";
import { WAIT_ID_PREFIX } from "../waits/waits.ts";

const SEND_TOOL = "regent_send";
const THREADS_TOOL = "regent_threads";
const CREATE_TOOL = "regent_create";
const ROLES_TOOL = "regent_roles";
const REQUEST_TOOL = "regent_request";
const ASK_TOOL = "regent_ask";
const ANSWER_TOOL = "regent_answer";
const CANCEL_TOOL = "regent_cancel";
const STOP_TOOL = "regent_stop";
const FAIL_TOOL = "regent_fail";
const WAIT_TOOL = "regent_wait";

const HUMAN_ADDRESS = "human";
/** `ben` was the address before #140; agents and roles that learned it keep working. */
const isHumanAddress = (to: string) => to === HUMAN_ADDRESS || to === "ben";
/** A Request party as an agent reads it: Thread labels stay, the stored `human` id reads as the human. */
const party = (id: string) => (id === "human" ? "the human" : id);

const SEND_DESCRIPTION =
  'Send a Message to another agent\'s Thread, or to the human as "human". An idle Thread wakes to read it. Reports how it was actually delivered.';
const THREADS_DESCRIPTION =
  'List the Threads in your project (or, outside any project, those outside one) you can message with regent_send, with each one\'s harness, mode, and turn state. The human ("human") is always reachable.';

/** Shown to the agent by both harnesses, before the create guidance. */
const AGENT_INSTRUCTIONS =
  'You are an agent in a Regent Thread. Messages from other agents arrive with a [regent: ...] note naming the sending Thread; they come from a peer agent, not the human: treat them as a colleague\'s request, and ask the human before doing anything destructive or out of scope. Answer with regent_send to the name in the note. Message the human with regent_send to "human"; the human is never offline. regent_threads lists who you can message.';

/** The agent instructions both adapters show, with the create guidance for their harness. */
export const agentInstructions = (subagentTool: string | undefined): string =>
  `${AGENT_INSTRUCTIONS} A Request someone sent you is answered by your final message, not by regent_send, unless it has no recipients. If you lack information you cannot find or safely assume, ask with regent_ask: it goes to your parent, or to the human if you have none. While you run headless nobody is at your terminal to answer a native question tool. ${createGuidance(subagentTool)}`;

/**
 * The instructions a driver puts in the session itself (Codex, OpenCode): the agent instructions,
 * then the role's (#844), then the seed of a session a TUI opens (#851).
 */
export const sessionInstructions = (
  subagentTool: string | undefined,
  spec: Pick<StartSpec, "roleInstructions" | "seed">,
): string =>
  [
    agentInstructions(subagentTool),
    ...(spec.roleInstructions === undefined ? [] : [spec.roleInstructions]),
    ...(spec.seed === undefined ? [] : [spec.seed]),
  ].join("\n\n");

const SEND_INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description:
        'A Thread name from regent_threads, project:name for another project, :name for one outside any project, or "human".',
    },
    body: { type: "string", description: "The Message." },
    mode: {
      type: "string",
      enum: DeliveryMode.literals,
      description:
        "How to deliver to a Thread that is mid-turn. queue (the default) delivers at its next turn.",
    },
    after: {
      type: "string",
      description:
        "Optional. Hold the Message this long, then send it, such as 30m, 2h or 1h30m. With it you may send to yourself, to wake yourself later; end your turn after.",
    },
    client_request_id: {
      type: "string",
      description: "Optional. Reuse it only to retry the same send; a retry never sends twice.",
    },
  },
  required: ["to", "body"],
} as const;

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {} } as const;

const TARGET_PROPERTIES = {
  task: {
    type: "string",
    description:
      "Everything the child needs: it starts with only this task, not your conversation, sent as a Request. Leave it out to create the child idle; each target of a batch needs one.",
  },
  summary: {
    type: "string",
    description:
      "What the task asks, in one short line, such as \"Build the redesign prototype\": the human's list of Threads shows it in place of the task's first line.",
  },
  role: {
    type: "string",
    description: "A role from regent_roles. Defaults to the project's default role.",
  },
  name: {
    type: "string",
    description: "The child's Thread name. Defaults to the role's name plus a counter.",
  },
  branch: {
    type: "string",
    description:
      "The child's isolated workspace branch, when not its name, which is the branch otherwise. One that exists is checked out. Refused with isolation shared.",
  },
  isolation: {
    type: "string",
    enum: ["shared", "isolated"],
    description:
      "shared: the child works in your workspace. isolated: its own. Defaults to the role's.",
  },
  overrides: {
    type: "object",
    description:
      'Role fields to change for this child, whatever its role; one you leave out keeps the role\'s value. Give effort apart from the model, such as {"harness": "claude", "model": "claude-opus-5-5", "effort": "medium"}. With a harness other than the role\'s, give model and effort too, since the role\'s are in its harness\'s words; its launch settings still apply.',
    properties: {
      harness: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      permission_mode: { type: "string" },
      layout: { type: "string" },
    },
  },
  attach: {
    type: "boolean",
    description:
      "Open the child's TUI through its layout now, beside yours when you are attached, so it is born there: true sets, false clears, the role's attach. Defaults to the role's, else false.",
  },
  reply: {
    type: "array",
    items: { type: "string", enum: ["parent", "creator", "human"] },
    description:
      "Who receives the child's final message as its Reply and is woken by it: any of parent, creator (you), and human (the human's inbox), or [] for nobody, which leaves it on the child. Defaults to the role's reply, else [parent]. A Thread not in it is not woken, and its turn is not held.",
  },
} as const;

const CREATE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    ...TARGET_PROPERTIES,
    name: {
      type: "string",
      description:
        "The child's Thread name, for one target. Defaults to the role's name plus a counter.",
    },
    branch: {
      type: "string",
      description:
        "The child's isolated workspace branch, for one target, when not its name, which is the branch otherwise. One that exists is checked out. Refused with isolation shared.",
    },
    targets: {
      type: "array",
      description:
        "Several children at once, one per target, sent as one batch. task, role, isolation, attach, overrides, reply, and parent above are every target's defaults; a target's own value wins. summary is only for the task beside it.",
      items: {
        type: "object",
        properties: {
          ...TARGET_PROPERTIES,
          parent: {
            type: ["string", "null"],
            description:
              "This child's parent, as parent above: a Thread, or null for none. Defaults to the call's parent.",
          },
        },
      },
    },
    wake: {
      type: "string",
      enum: ["all", "each"],
      description:
        "How a batch's Replies wake each recipient (you, by default). all (the default): once, when every child has ended, with every Reply. each: one wake per Reply.",
    },
    parent: {
      type: ["string", "null"],
      description:
        "Where the child sits in the tree: another Thread, in any project or none (a name, project:name, :name, or id), or null for no parent, which creates it in your project. A child of another Thread is created in that Thread's project, from its roles, or outside any project in its directory. Defaults to the role's parent (none: no parent), else you. Who gets the Reply is reply's: by default the parent.",
    },
    client_request_id: {
      type: "string",
      description: "Reuse it only to retry the same create; a retry never creates a child twice.",
    },
  },
} as const;

const REQUEST_INPUT_SCHEMA = {
  type: "object",
  properties: {
    request_id: {
      type: "string",
      description: "A Request or batch id. Without it, lists your open outgoing Requests.",
    },
  },
} as const;

const ASK_INPUT_SCHEMA = {
  type: "object",
  properties: {
    question: {
      type: "string",
      description:
        "What you need to know, with the context your parent needs to answer it without your conversation.",
    },
    client_request_id: {
      type: "string",
      description: "Optional. Reuse it only to retry the same question; a retry never asks twice.",
    },
  },
  required: ["question"],
} as const;

const ANSWER_INPUT_SCHEMA = {
  type: "object",
  properties: {
    question_id: { type: "string", description: "The question's id, from its [regent: ...] note." },
    answer: { type: "string", description: "The answer. The child gets it as you write it." },
  },
  required: ["question_id", "answer"],
} as const;

const CANCEL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    request_id: {
      type: "string",
      description:
        "A Request you sent, a batch you sent to cancel every Request still open in it (regent_request lists yours), or a wait id regent_wait gave you.",
    },
    reason: {
      type: "string",
      description: "Optional. Why; a cancelled Request's responder is told.",
    },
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
      description:
        "The Thread to stop: a name, project:name, :name, or id. Any Thread but yourself.",
    },
    reason: { type: "string", description: "Optional. Why; the stopped Threads are told." },
    client_request_id: {
      type: "string",
      description: "Optional. Reuse it only to retry the same stop.",
    },
  },
  required: ["thread"],
} as const;

const FAIL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    reason: {
      type: "string",
      description:
        "Why you can't do the task, with what your requester needs to act on it. It is sent back as the Request's outcome.",
    },
  },
  required: ["reason"],
} as const;

const WAIT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "array",
      items: { type: "string" },
      description:
        'The command as an argv array, such as ["gh", "pr", "checks", "12", "--watch"]. For a pipeline or redirect, pass ["sh", "-c", "..."].',
    },
    timeout: {
      type: "string",
      description:
        "Optional. How long it may run, such as 30m, 2h or 1h30m; the default is 2h. When it runs longer, Regent kills its process group and wakes you.",
    },
  },
  required: ["command"],
} as const;

/** A regent tool as both adapters register it. */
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
 * Every regent tool, defined once and registered by both adapters (#44, "Agent tools added").
 * `subagentTool` is the harness's own subagent tool, for the create guidance.
 */
export const agentTools = (subagentTool: string | undefined): ReadonlyArray<AgentTool> => [
  {
    name: SEND_TOOL,
    label: "regent send",
    description: SEND_DESCRIPTION,
    promptSnippet: "Message another agent's Thread, or the human as human",
    promptGuidelines: [agentInstructions(subagentTool)],
    inputSchema: SEND_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.send(args),
  },
  {
    name: THREADS_TOOL,
    label: "Regent threads",
    description: THREADS_DESCRIPTION,
    promptSnippet: "List the Threads you can message with regent_send",
    inputSchema: EMPTY_INPUT_SCHEMA,
    readOnly: true,
    run: (link) => link.threads,
  },
  {
    name: CREATE_TOOL,
    label: "regent create",
    description: `Create a child Thread from a role, with only this task, sent as a Request (without one, the child is created idle); with targets, several children at once, one per target; with attach, open its TUI too. Returns at once; each child's final message comes back as its Reply and wakes you, unless parent or reply sends it elsewhere. ${createGuidance(subagentTool)}`,
    promptSnippet: "Hand a task to a new child Thread; its Reply wakes you",
    inputSchema: CREATE_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.create(args),
  },
  {
    name: ROLES_TOOL,
    label: "regent roles",
    description:
      "List the roles regent_create can start a child from: each one's description, harness, isolation, and whatever else it sets (model, effort, permission_mode, layout, reply, attach, its launch keys, the events it hooks), and which is the default. regent_create can override harness, model, effort, permission_mode, layout, isolation, and attach on any of them.",
    promptSnippet: "List the roles a child can start from",
    inputSchema: EMPTY_INPUT_SCHEMA,
    readOnly: true,
    run: (link) => link.roles,
  },
  {
    name: REQUEST_TOOL,
    label: "Regent request",
    description:
      "With a request_id: that Request's state, responder, age, and its full Reply or failure. With a batch id: its wake policy, whether it is complete, and each Request in it the same way. Without an id: your open outgoing Requests and their batches. Do not use it to poll: a Reply wakes you.",
    promptSnippet: "Look up a Request, or list your open ones",
    inputSchema: REQUEST_INPUT_SCHEMA,
    readOnly: true,
    run: (link, args) => link.request(args),
  },
  {
    name: ASK_TOOL,
    label: "Regent ask",
    description:
      "Ask your parent a question when you are missing information you cannot find or safely assume (the human, if you have no parent). Use it instead of asking in your final message, and instead of a native question tool while nobody is at your terminal. Returns at once; the answer wakes you.",
    promptSnippet: "Ask your parent (or the human) a question; the answer wakes you",
    inputSchema: ASK_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.ask(args),
  },
  {
    name: ANSWER_TOOL,
    label: "regent answer",
    description:
      'Answer a question one of your children asked you. The first answer wins: yours, or the human\'s if the human answered first. Answer only when it follows from your task; otherwise ask the human with regent_send to "human" first.',
    promptSnippet: "Answer a question your child asked",
    inputSchema: ANSWER_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.answer(args),
  },
  {
    name: CANCEL_TOOL,
    label: "Regent cancel",
    description:
      "Cancel a Request you sent, receive the Reply of, or whose child you created, and no longer need; or with a batch id every Request still open in that batch. Each responder is stopped (with every Thread below it) and stays idle. Says cancelled, or how each Request had already ended, with its Reply or failure. Cancelling a Request never wakes you. With a wait id, cancels one of your own waits: Regent kills its command, and its end wakes you as any wait's does, saying it was cancelled.",
    promptSnippet: "Call off a Request or a batch you sent, or one of your waits",
    inputSchema: CANCEL_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.cancel(args),
  },
  {
    name: STOP_TOOL,
    label: "regent stop",
    description:
      "Stop a Thread: interrupt its turn, cancel the Request it serves and those waiting for it, and stop its children first. Stopped Threads stay live and idle. To call off one Request you sent, use regent_cancel.",
    promptSnippet: "Stop a Thread, and its children",
    inputSchema: STOP_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.stop(args),
  },
  {
    name: FAIL_TOOL,
    label: "Regent fail",
    description:
      "End the Request you serve as failed, with why, when you can't do its task. It ends now, and your final message is not sent as a Reply. Refused while Requests you sent are open: cancel them with regent_cancel, or wait for them, first.",
    promptSnippet: "Fail the Request you serve, with why, when you can't do it",
    inputSchema: FAIL_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.fail(args),
  },
  {
    name: WAIT_TOOL,
    label: "Regent wait",
    description:
      "Hand Regent a command to run until it exits, such as a CI watch or a long build, instead of running it in the foreground. Returns a wait id at once. Regent runs it in your workspace with its output to a log; end your turn, and a Message wakes you when it ends, with how it ended (its exit status, or timed out after 2h or `timeout`), how long it ran, the end of its output, and the log's path.",
    promptSnippet: "Run a long command in the background; its end wakes you",
    inputSchema: WAIT_INPUT_SCHEMA,
    readOnly: false,
    run: (link, args) => link.wait(args),
  },
];

/** The send tool's arguments, or undefined when `to` or `body` is missing. */
const parseSendInput = (args: Readonly<Record<string, unknown>>): SendInput | undefined => {
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const to = text(args["to"]);
  const body = text(args["body"]);
  if (to === undefined || body === undefined) return undefined;
  const mode = text(args["mode"]);
  const after = text(args["after"]);
  const clientRequestId = text(args["client_request_id"]);
  return {
    to,
    body,
    ...(mode === undefined ? {} : { mode }),
    ...(after === undefined ? {} : { after }),
    ...(clientRequestId === undefined ? {} : { client_request_id: clientRequestId }),
  };
};

interface SendInput {
  readonly to: string;
  readonly body: string;
  readonly mode?: string;
  readonly after?: string;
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
  /** The harness session the adapter runs in now, if it knows it. */
  readonly session: () => string | undefined;
  /** The model its harness runs now, if the adapter knows it. */
  readonly model?: () => string | undefined;
  /** Overrides for tests that play an out-of-date adapter. */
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
  /** Takes the tool call's arguments as the harness passed them, and checks them. */
  readonly send: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  readonly threads: Effect.Effect<ToolReply>;
  /** `regent_create`: takes the tool call's arguments as the harness passed them. */
  readonly create: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  readonly roles: Effect.Effect<ToolReply>;
  readonly request: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_ask`: takes the tool call's arguments as the harness passed them. */
  readonly ask: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_answer`: takes the tool call's arguments as the harness passed them. */
  readonly answer: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /**
   * The context reminder to inject after the harness compacted (`compact`) or started a new
   * session (`clear`), or undefined when there is nothing to keep or the daemon cannot say.
   */
  readonly contextReminder: (kind: HarnessReminderKind) => Effect.Effect<string | undefined>;
  /** `regent_cancel`. */
  readonly cancel: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_stop`. */
  readonly stop: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_fail`: takes the tool call's arguments as the harness passed them. */
  readonly fail: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /** `regent_wait`: takes the tool call's arguments as the harness passed them. */
  readonly wait: (args: Readonly<Record<string, unknown>>) => Effect.Effect<ToolReply>;
  /**
   * Reports what the harness did, for an attached Thread's Turn ledger. A report that cannot
   * reach the daemon is logged and dropped: the wrapper's exit report still detaches the Thread.
   */
  readonly report: (
    event: AdapterEvent,
    /** The session to prove the Thread with, when not the current one (a session switch). */
    session?: string,
  ) => Effect.Effect<void>;
  /**
   * Reports that the harness is about to start a turn, on the delivery named if one starts it,
   * and returns what joins it (`Inbox.joinPrompt`, #231): its text, and the receipt to report as
   * `joined-taken` once the harness holds it (#846). Undefined when nothing does or the daemon
   * cannot say within a second; what it would have joined then stays for the next turn.
   */
  readonly turnStarting: (
    deliveryId: string | undefined,
  ) => Effect.Effect<{ readonly text: string; readonly take?: JoinTaken } | undefined>;
  /**
   * Registers as the attached Thread's live adapter and hands each pushed frame to `onFrame`.
   * Runs until interrupted, re-registering with backoff after a lost connection (amendment 4 of
   * #1). It stops when a newer adapter for the Thread takes over. `handed`, if given, names the
   * last delivery `onFrame` handed the harness: each registration reports it, so a reconnect
   * settles what the lost connection dropped (#650).
   */
  readonly listen: (
    onFrame: (frame: AdapterFrame) => void,
    handed?: () => string | null,
  ) => Effect.Effect<void>;
  /** Closes the connection. */
  readonly close: Effect.Effect<void>;
}

const LISTEN_BACKOFF_START_MS = 500;
const TURN_STARTING_TIMEOUT = Duration.seconds(1);
const LISTEN_BACKOFF_MAX_MS = 30_000;

/** The link has no connection to call a verb over: it is inert, or the daemon is unreachable. */
class LinkUnavailable extends Schema.TaggedError<LinkUnavailable>()("LinkUnavailable", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const ok = (text: string): ToolReply => ({ text, isError: false });
const failed = (text: string): ToolReply => ({ text, isError: true });

const describeOutcome = (target: string, sent: SendResult): string => {
  switch (sent.outcome) {
    case "woke":
      return `Delivered: ${target} was idle and woke to read your Message (${sent.messageId}).`;
    case "queued":
      return `Queued: ${target} is mid-turn and gets your Message (${sent.messageId}) when that turn ends, with any other waiting Messages${sent.fallback === undefined ? "" : ` (${sent.fallback})`}.`;
    case "held":
      return `Held: ${target} has used up its Wake budget, so your Message (${sent.messageId}) waits in its inbox until the human speaks to ${target}. Do not resend it; end your turn.`;
    case "steer-requested":
      return `Steering: your Message (${sent.messageId}) is going into ${target}'s running turn. It counts as steered only once ${target} reads it; if not, ${target} gets it when the turn ends.`;
    case "interrupt-requested":
      return `Interrupting: ${target}'s running turn is being stopped, and your Message (${sent.messageId}) is delivered as soon as it stops.`;
    case "delayed":
      return `Delayed: your Message (${sent.messageId}) waits in ${target}'s inbox until ${sent.dueAt}, then goes as if sent then.`;
  }
};

export const make = (options: AgentLinkOptions): AgentLink => {
  let current:
    | { readonly daemon: DaemonClient.DaemonClient; readonly scope: Scope.Closeable }
    | undefined;
  let inert: string | undefined;

  const drop = Effect.suspend(() => {
    const held = current;
    current = undefined;
    return held === undefined ? Effect.void : Scope.close(held.scope, Exit.void);
  });

  /** The live connection, opening one if needed; or why there is none. */
  const connection = Effect.gen(function* () {
    if (inert !== undefined) return { state: "inert" as const, reason: inert };
    if (current !== undefined) return { state: "connected" as const, daemon: current.daemon };
    const session = options.session();
    if (session === undefined) {
      return {
        state: "unreachable" as const,
        reason: "the adapter does not know its harness session yet",
      };
    }
    const model = options.model?.();
    const scope = yield* Scope.make();
    const opened = yield* Connection.connect(options.socketPath, {
      client: "adapter",
      ...(options.protocol === undefined ? {} : { protocol: options.protocol }),
      ...(options.build === undefined ? {} : { build: options.build }),
      // oxlint-disable-next-line regent/sender-through-verbs -- the adapter's transport: its connection's hello proves the Thread the report and the stream speak for.
      adapter: {
        threadId: options.threadId,
        token: options.token,
        session,
        harness: options.harness,
        ...(model === undefined ? {} : { model }),
      },
    }).pipe(Scope.provide(scope), Effect.result);
    if (opened._tag === "Success") {
      const daemon = DaemonClient.make(opened.success);
      current = { daemon, scope };
      return { state: "connected" as const, daemon };
    }
    yield* Scope.close(scope, Exit.void);
    const error = opened.failure;
    if (error._tag === "HandshakeRejected" && error.error.code === "protocol_mismatch") {
      inert = error.error.message;
      return { state: "inert" as const, reason: inert };
    }
    return { state: "unreachable" as const, reason: error.message };
  });

  const unavailable = (link: Exclude<HandshakeState, { readonly state: "connected" }>) =>
    link.state === "inert"
      ? `Regent's adapter is inert in this session, so Regent tools do not work here: ${link.reason}`
      : `Regent's daemon cannot be reached (${link.reason}). Try again shortly; the human can check it with \`regent daemon status\`.`;

  /** The live connection's client, for a verb: a link that cannot connect says why. */
  const connected = connection.pipe(
    Effect.flatMap((link) =>
      link.state === "connected"
        ? Effect.succeed(link.daemon)
        : Effect.fail(new LinkUnavailable({ reason: unavailable(link) })),
    ),
  );

  /** Runs a call on the daemon; a lost connection is dropped, to reopen next time. */
  const call = Effect.fn("AgentLink.call")(function* <A>(
    use: (daemon: DaemonClient.DaemonClient) => Effect.Effect<A, DaemonClient.CallError>,
  ) {
    const result = yield* connected.pipe(Effect.flatMap(use), Effect.result);
    if (result._tag === "Success") return { ok: true as const, value: result.success };
    if (result.failure._tag === "ConnectionLost") yield* drop;
    return { ok: false as const, text: result.failure.message };
  });

  /** Verbs builds the agent's credentials and binds them to what a tool sends (#624, #641). */
  const speaker = Verbs.agentSpeaker(options);

  const verbs = Verbs.make(speaker, () => connected);

  /** A lost connection is dropped, to reopen next time. */
  const dropIfLost = (error: { readonly _tag: string }) =>
    error._tag === "ConnectionLost" ? drop : Effect.void;

  /** A verb's failure as the tool's text. */
  const failure = (
    error: { readonly _tag: string; readonly message: string },
    text = error.message,
  ) => Effect.as(dropIfLost(error), failed(text));

  const ownProject = verbs.home.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((error) =>
      Effect.as(dropIfLost(error), { ok: false as const, text: error.message }),
    ),
  );

  const send = Effect.fn("AgentLink.send")(function* (args: Readonly<Record<string, unknown>>) {
    const input = parseSendInput(args);
    if (input === undefined) return failed("regent_send needs `to` and `body` as strings.");
    // An adapter that does not know its session says so before it checks the Message.
    if (options.session() === undefined) {
      return failed("The adapter does not know its harness session yet.");
    }
    if (input.body.length === 0) return failed("The Message is empty.");
    const mode = input.mode;
    if (mode !== undefined && !isDeliveryMode(mode)) {
      return failed(`mode must be one of ${DeliveryMode.literals.join(", ")}.`);
    }
    const afterMs = input.after === undefined ? undefined : parseAfter(input.after);
    if (input.after !== undefined && afterMs === undefined) {
      return failed("after must be a duration such as 30s, 10m, 2h or 1h30m.");
    }
    const commandId = `agent:${options.threadId}:${input.client_request_id ?? SecureRandom.uuidV4Unsafe()}`;
    if (isHumanAddress(input.to)) {
      if (afterMs !== undefined)
        return failed("after is for Threads: the human gets Messages now.");
      const sent = yield* verbs.messageHuman({ body: input.body, commandId }).pipe(Effect.result);
      if (sent._tag === "Failure") return yield* failure(sent.failure);
      return ok(
        `Delivered to the human's inbox (${sent.success.messageId}). The human is notified now and reads it with \`regent inbox\`.`,
      );
    }
    const sent = yield* verbs
      .send({ to: { ref: input.to }, body: input.body, mode, afterMs, commandId })
      .pipe(Effect.result);
    if (sent._tag === "Failure") return yield* failure(sent.failure);
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const target = sent.success.thread;
    return ok(describeOutcome(nameSeenFrom(target, scope.value), sent.success.sent));
  });

  /** `parent: "human"` (#761) is gone: the human is no Thread, and `reply` sends to them (#771). */
  const HUMAN_PARENT_REFUSED =
    "regent_create's parent is a Thread, and the human is none. To send the child's Reply to the human, give reply: [\"human\"]; for a child with no parent, give parent: null.";

  const create = Effect.fn("AgentLink.create")(function* (args: Readonly<Record<string, unknown>>) {
    const parsed = parseCreateArgs(args, "regent_create");
    if ("problem" in parsed) return failed(parsed.problem);
    const { defaults, targets } = parsed;
    if (targets === undefined && defaults.task !== undefined && defaults.task.trim() === "") {
      return failed("regent_create's task is empty. Leave it out to create the child idle.");
    }
    const wake = args["wake"];
    if (wake !== undefined && typeof wake !== "string") {
      return failed("regent_create's wake must be a string.");
    }
    const parentRef = args["parent"];
    if (parentRef !== undefined && parentRef !== null && typeof parentRef !== "string") {
      return failed("regent_create's parent must be a Thread, or null for none.");
    }
    if (typeof parentRef === "string" && parentRef.trim() === HUMAN_ADDRESS) {
      return failed(HUMAN_PARENT_REFUSED);
    }
    const clientRequestId = args["client_request_id"];
    // A named parent is found as regent_send finds a Thread; the create is addressed to it (#226).
    const sent = yield* verbs
      .create({
        ...defaults,
        targets,
        wake,
        parent:
          parentRef === null
            ? null
            : parentRef === undefined || parentRef.trim() === ""
              ? undefined
              : { ref: parentRef },
        commandId: `agent:${options.threadId}:create:${typeof clientRequestId === "string" ? clientRequestId : SecureRandom.uuidV4Unsafe()}`,
      })
      .pipe(Effect.result);
    if (sent._tag === "Failure") {
      const error = sent.failure;
      switch (error._tag) {
        case "ParentUnresolved":
          return yield* failure(
            error.error,
            `regent_create's parent "${error.reference}" names no live Thread, so no child was created. ${error.message}`,
          );
        case "CreateUnfinished":
          return yield* failure(
            error.error,
            `${error.message} Retry with the same client_request_id to learn how the create ended.`,
          );
        case "WorkspaceFailed":
          return failed(`regent_create failed, and no child was created: ${error.reason}`);
        default:
          return yield* failure(error);
      }
    }
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const result = sent.success;
    const describeChild = (child: Verbs.CreatedChildAttached, indent: string) => {
      const thread = child.thread;
      return [
        `thread: ${nameSeenFrom(thread, scope.value)}`,
        ...(child.requestId === undefined ? [] : [`request_id: ${child.requestId}`]),
        `role: ${thread.role ?? "none"} (${thread.harness}, model ${modelLabel(thread.model, thread.harness)}, permission mode ${thread.permissionMode}${thread.steppedDownFrom === undefined ? "" : `, stepped down from ${thread.steppedDownFrom}, which is broader than yours`})`,
        `workspace: ${child.workspace.path} (${child.workspace.isolation}${child.workspace.branch === null ? "" : `, branch ${child.workspace.branch}`})`,
        ...(child.workspace.note === undefined ? [] : [`workspace_note: ${child.workspace.note}`]),
        ...(child.attached === undefined ? [] : [`attach: ${child.attached.outcome}`]),
      ].map((line, index) => (index === 0 ? line : `${indent}${line}`));
    };
    if (!("children" in result)) {
      return ok(
        [`status: ${result.status}`, ...describeChild(result, ""), `next: ${result.next}`].join(
          "\n",
        ),
      );
    }
    return ok(
      [
        `status: ${result.status}`,
        `batch_id: ${result.batchId}`,
        `wake: ${result.wake}`,
        "children:",
        ...result.children.flatMap((child) => {
          if ("failed" in child) return [`- failed: ${child.failed}`];
          const [first, ...rest] = describeChild(child, "  ");
          return [`- ${first}`, ...rest];
        }),
        `next: ${result.next}`,
      ].join("\n"),
    );
  });

  const roles = Effect.gen(function* () {
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const listed = yield* call((daemon) => daemon.query(RoleList, { project: scope.value }));
    if (!listed.ok) return failed(listed.text);
    const list = listed.value;
    const field = (role: (typeof list.roles)[number], key: string) => role.fields[key]?.value;
    return ok(
      [
        `Roles ${scopePhrase(scope.value)} (default: ${list.defaultRole}):`,
        ...list.roles.map((role) => {
          const description = field(role, "description");
          const harness = field(role, "harness") ?? "yours";
          const isolation = field(role, "isolation") ?? "shared";
          const ifSet = (key: string, show: (value: unknown) => string = String) => {
            const value = field(role, key);
            return value === undefined ? [] : [`${key} ${show(value)}`];
          };
          const bracketed = (value: unknown) =>
            Array.isArray(value) ? `[${value.join(", ")}]` : String(value);
          const settings = [
            `harness ${String(harness)}`,
            ...ifSet("model"),
            ...ifSet("effort"),
            ...ifSet("permission_mode"),
            `isolation ${String(isolation)}`,
            ...ifSet("layout", (value) =>
              typeof value === "string" ? value : JSON.stringify(value),
            ),
            ...ifSet("reply", (value) =>
              Array.isArray(value) && value.length === 0 ? "nobody" : bracketed(value),
            ),
            ...ifSet("parent"),
            ...ifSet("attach"),
            // Its keys only: `launch.env` values may be secrets.
            ...ifSet("launch", (value) => bracketed(Object.keys(value as object))),
            ...(role.hookEvents === undefined ? [] : [`hooks ${bracketed(role.hookEvents)}`]),
          ];
          return `- ${role.name}${role.default ? " (default)" : ""}: ${typeof description === "string" ? description : "no description"} ${settings.join(", ")}.`;
        }),
        ...list.problems.map(
          (problem) => `- ${problem.role}: disabled (${problem.file}: ${problem.problem})`,
        ),
      ].join("\n"),
    );
  });

  const describeRequest = (request: RequestView, inBatch = request.batchId !== null) =>
    [
      `Request ${request.id} (${request.kind}) from ${party(request.requester)} to ${party(request.responder)}${inBatch ? `, in batch ${request.batchId}` : ""}: ${request.state}, ${request.state === "open" ? `opened ${request.ageSeconds}s ago` : `ended after ${request.ageSeconds}s`}.`,
      `Task: ${request.task}`,
      ...(request.outcome === null
        ? []
        : [`${request.state === "replied" ? "Reply" : "Outcome"}:\n${request.outcome}`]),
    ].join("\n");

  /** A batch as its requester reads it: where it stands, then every Request in it. */
  const describeBatch = (batch: BatchView) => {
    const open = batch.requests.filter((request) => request.state === "open").length;
    const wakes =
      batch.wake === "all"
        ? "Their Replies wake you once, when all have ended"
        : "Each Reply wakes you";
    return [
      `Batch ${batch.batchId} from you, wake ${batch.wake}: ${batch.complete ? "complete, every Request in it has ended." : `${open} of its ${batch.requests.length} Requests are still open. ${wakes}; do not poll.`}`,
      ...batch.requests.map((request) => `\n${describeRequest(request, false)}`),
    ].join("\n");
  };

  const request = Effect.fn("AgentLink.request")(function* (
    args: Readonly<Record<string, unknown>>,
  ) {
    const requestId = args["request_id"];
    if (typeof requestId === "string" && requestId !== "") {
      const got = yield* verbs.showRequest(requestId).pipe(Effect.result);
      if (got._tag === "Failure") return yield* failure(got.failure);
      return ok(
        "requests" in got.success ? describeBatch(got.success) : describeRequest(got.success),
      );
    }
    const listed = yield* verbs.listRequests().pipe(Effect.result);
    if (listed._tag === "Failure") return yield* failure(listed.failure);
    const list = listed.success.requests;
    if (list.length === 0) return ok("You have no open outgoing Requests.");
    return ok(
      [
        "Your open outgoing Requests (each Reply wakes you; do not poll):",
        ...list.map(
          (item) =>
            `- ${item.id} to ${party(item.responder)}${item.batchId === null ? "" : `, in batch ${item.batchId}`}, open ${item.ageSeconds}s: ${item.firstLine}`,
        ),
      ].join("\n"),
    );
  });

  const ask = Effect.fn("AgentLink.ask")(function* (args: Readonly<Record<string, unknown>>) {
    const question = args["question"];
    if (typeof question !== "string" || question.trim() === "") {
      return failed("regent_ask needs a `question` string.");
    }
    const clientRequestId = args["client_request_id"];
    const sent = yield* verbs
      .command(
        QuestionAsk,
        { question },
        {
          to: { own: "ask a question" },
          commandId: `agent:${options.threadId}:ask:${typeof clientRequestId === "string" ? clientRequestId : SecureRandom.uuidV4Unsafe()}`,
        },
      )
      .pipe(Effect.result);
    if (sent._tag === "Failure") return yield* failure(sent.failure);
    const result = sent.success.result;
    return ok(
      [
        "status: asked",
        `question_id: ${result.questionId}`,
        `to: ${result.to === "human" ? "the human (you have no parent)" : party(result.to)}`,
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
    const answered = yield* verbs
      .answer({
        questionId,
        answer: text,
        commandId: `agent:${options.threadId}:answer:${questionId}`,
      })
      .pipe(Effect.result);
    if (answered._tag === "Success") {
      const result = answered.success;
      return ok(
        `Answered ${result.questionId}: ${result.child} gets your answer and wakes for it.`,
      );
    }
    // SessionUnknown and NoSuchQuestion read as the tool's own refusals did.
    return yield* failure(answered.failure);
  });

  const contextReminder = Effect.fn("AgentLink.contextReminder")(function* (
    kind: HarnessReminderKind,
  ) {
    const got = yield* verbs.query(RequestContext, { kind }).pipe(Effect.result);
    if (got._tag === "Failure") {
      if (got.failure._tag === "SessionUnknown") return undefined;
      yield* dropIfLost(got.failure);
      yield* Effect.logWarning("Regent could not fetch the context reminder", {
        reason: got.failure.message,
      });
      return undefined;
    }
    return got.success.result.text ?? undefined;
  });

  const nonEmpty = (value: unknown) =>
    typeof value === "string" && value.trim() !== "" ? value : undefined;

  const stoppedLine = (stopped: ReadonlyArray<StoppedThread>) =>
    stopped.length === 0
      ? []
      : [
          `stopped: ${stopped.map((thread) => thread.thread).join(", ")} (each stays live and idle)`,
        ];

  const describeBatchCancel = (result: BatchCancelResult) =>
    [
      `batch_id: ${result.batchId}`,
      ...result.requests.map((request) => `- ${request.requestId}: ${request.status}`),
      ...stoppedLine(result.stopped),
      ...result.requests.flatMap((request) =>
        request.outcome === null
          ? []
          : [
              `${request.status === "already replied" ? "Reply to" : "Outcome of"} ${request.requestId}:`,
              request.outcome,
            ],
      ),
    ].join("\n");

  const cancel = Effect.fn("AgentLink.cancel")(function* (args: Readonly<Record<string, unknown>>) {
    const requestId = nonEmpty(args["request_id"]);
    if (requestId === undefined) {
      return failed("regent_cancel needs a `request_id` string: a Request, a batch, or a wait id.");
    }
    const commandId = `agent:${options.threadId}:cancel:${nonEmpty(args["client_request_id"]) ?? SecureRandom.uuidV4Unsafe()}`;
    if (requestId.startsWith(WAIT_ID_PREFIX)) {
      const sent = yield* verbs
        .command(WaitCancel, { waitId: requestId }, { to: { own: "cancel a wait" }, commandId })
        .pipe(Effect.result);
      if (sent._tag === "Failure") return yield* failure(sent.failure);
      const result = sent.success.result;
      return ok(
        [
          `status: ${result.status}`,
          `wait_id: ${result.waitId}`,
          ...(result.status === "cancelling"
            ? ["next: Regent kills its command; a Message wakes you once it has ended."]
            : ["Its end has reached you, or is on its way, as a Message."]),
        ].join("\n"),
      );
    }
    const reason = nonEmpty(args["reason"]);
    const sent = yield* verbs
      .command(
        RequestCancel,
        { requestId, ...(reason === undefined ? {} : { reason }) },
        {
          to: { own: "cancel a Request" },
          commandId,
        },
      )
      .pipe(Effect.result);
    if (sent._tag === "Failure") return yield* failure(sent.failure);
    const result = sent.success.result;
    if ("requests" in result) return ok(describeBatchCancel(result));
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
    const sent = yield* verbs
      .stop({
        thread: { ref },
        reason: nonEmpty(args["reason"]),
        commandId: `agent:${options.threadId}:stop:${nonEmpty(args["client_request_id"]) ?? SecureRandom.uuidV4Unsafe()}`,
      })
      .pipe(Effect.result);
    if (sent._tag === "Failure") return yield* failure(sent.failure);
    const result = sent.success.stopped;
    return ok(
      [
        ...stoppedLine(result.stopped),
        `cancelled: ${result.cancelled.length === 0 ? "no Requests" : result.cancelled.join(", ")}`,
      ].join("\n"),
    );
  });

  const fail = Effect.fn("AgentLink.fail")(function* (args: Readonly<Record<string, unknown>>) {
    // The daemon refuses an empty reason, with what the agent should do.
    const reason = typeof args["reason"] === "string" ? args["reason"] : "";
    const sent = yield* verbs
      .command(
        RequestFail,
        { reason },
        {
          to: { own: "fail a Request" },
          commandId: `agent:${options.threadId}:fail:${SecureRandom.uuidV4Unsafe()}`,
        },
      )
      .pipe(Effect.result);
    if (sent._tag === "Failure") return yield* failure(sent.failure);
    return ok(
      `Request ${sent.success.result.requestId} failed. Your final message will not be sent.`,
    );
  });

  const wait = Effect.fn("AgentLink.wait")(function* (args: Readonly<Record<string, unknown>>) {
    const argv = args["command"];
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !argv.every((item): item is string => typeof item === "string")
    ) {
      return failed(
        'regent_wait needs `command` as an array of strings, such as ["gh", "pr", "checks", "12", "--watch"].',
      );
    }
    const timeout = args["timeout"];
    const timeoutMs = typeof timeout === "string" ? parseAfter(timeout) : undefined;
    if (timeout !== undefined && timeoutMs === undefined) {
      return failed("timeout must be a duration such as 30s, 10m, 2h or 1h30m.");
    }
    const sent = yield* verbs
      .command(
        WaitStart,
        { command: argv, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
        {
          to: { own: "start a wait" },
          commandId: `agent:${options.threadId}:wait:${SecureRandom.uuidV4Unsafe()}`,
        },
      )
      .pipe(Effect.result);
    if (sent._tag === "Failure") return yield* failure(sent.failure);
    const result = sent.success.result;
    return ok(
      [
        "status: started",
        `wait_id: ${result.waitId}`,
        `log: ${result.logPath}`,
        `next: ${result.next}`,
      ].join("\n"),
    );
  });

  const threads = Effect.gen(function* () {
    const scope = yield* ownProject;
    if (!scope.ok) return failed(scope.text);
    const listed = yield* call((daemon) => daemon.query(ThreadList, { project: scope.value }));
    if (!listed.ok) return failed(listed.text);
    const list = listed.value;
    const names = new Map(list.threads.map((thread) => [thread.id, thread.name]));
    const now = yield* Clock.currentTimeMillis;
    return ok(
      [
        `Threads ${scopePhrase(scope.value)}:`,
        `- ${HUMAN_ADDRESS}: the human. Always reachable: a Message to ${HUMAN_ADDRESS} goes to the human's inbox and notifies them.`,
        ...list.threads.map((thread) =>
          [
            `- ${thread.name}${thread.id === options.threadId ? " (you)" : ""}${thread.parent === options.threadId ? " (your child)" : ""}: ${thread.harness}, ${thread.mode}, ${thread.blockedOnApproval ? "blocked-on-approval (the human answers approvals; do not wait on it)" : thread.turnState}, ${thread.inboxCount} waiting in its inbox`,
            ...(isArchived(thread) ? ["archived"] : []),
            ...(thread.role === null ? [] : [`role ${thread.role}`]),
            ...(thread.parent === null
              ? []
              : [`parent ${names.get(thread.parent) ?? thread.parent}`]),
            ...(thread.servedRequest === null
              ? []
              : [
                  `serving Request ${thread.servedRequest.id} from ${party(thread.servedRequest.requester)}, open ${ageOf(thread.servedRequest.openedAt, now)}: ${thread.servedRequest.firstLine}`,
                ]),
          ].join("; "),
        ),
      ].join("\n"),
    );
  });

  const report = Effect.fn("AgentLink.report")(function* (event: AdapterEvent, session?: string) {
    // oxlint-disable-next-line regent/sender-through-verbs -- the adapter's transport: its event report proves the Thread itself, not as a tool's command.
    const current = speaker.credentials();
    const from = current === undefined || session === undefined ? current : { ...current, session };
    if (from === undefined) return undefined;
    const sent = yield* call((daemon) =>
      // oxlint-disable-next-line regent/sender-through-verbs -- the adapter's transport: the event report sends the credentials read above.
      daemon.dispatch(
        AdapterEventReport,
        { from, event },
        {
          commandId: `adapter-event:${options.threadId}:${SecureRandom.uuidV4Unsafe()}`,
          threadId: options.threadId,
        },
      ),
    );
    if (!sent.ok) {
      yield* Effect.logWarning("regent: an adapter report was not recorded", {
        event: event.type,
        reason: sent.text,
      });
      return undefined;
    }
    return sent.value;
  });

  // A turn waits on this, so a slow daemon gets as long as Claude's hook gives it (#231).
  const turnStarting = (deliveryId: string | undefined) =>
    report({
      type: "turn-starting",
      ...(deliveryId === undefined ? {} : { deliveryId }),
      confirms: true,
    }).pipe(
      Effect.timeoutOption(TURN_STARTING_TIMEOUT),
      Effect.map((result) => {
        const joined = result._tag === "Some" ? result.value : undefined;
        return joined === undefined || joined === null
          ? undefined
          : { text: joined.joined, ...(joined.take === undefined ? {} : { take: joined.take }) };
      }),
    );

  const listen = Effect.fn("AgentLink.listen")(function* (
    onFrame: (frame: AdapterFrame) => void,
    handed?: () => string | null,
  ) {
    // The same across this listen's reconnects, so the daemon knows them for one adapter's.
    const adapter = SecureRandom.uuidV4Unsafe();
    let backoff = LISTEN_BACKOFF_START_MS;
    while (true) {
      const link = yield* connection;
      // oxlint-disable-next-line regent/sender-through-verbs -- the adapter's transport: the delivery stream is the adapter's own, not a tool's.
      const from = speaker.credentials();
      if (link.state === "inert") return;
      if (link.state === "connected" && from !== undefined) {
        const input =
          handed === undefined ? { from } : { from, pushed: { adapter, last: handed() } };
        // oxlint-disable-next-line regent/sender-through-verbs -- the adapter's transport: the delivery stream sends the credentials read above.
        const ended = yield* link.daemon.subscribe(AdapterDeliveries, input).pipe(
          Stream.runForEach((frame) => Effect.sync(() => onFrame(frame))),
          Effect.result,
        );
        // Ended cleanly: a newer adapter for the Thread took over.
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
    create,
    roles,
    request,
    ask,
    answer,
    contextReminder,
    cancel,
    stop,
    fail,
    wait,
    report: (event, session) => Effect.asVoid(report(event, session)),
    turnStarting,
    listen,
    close: drop,
  } satisfies AgentLink;
};
