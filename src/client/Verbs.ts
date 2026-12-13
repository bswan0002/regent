/**
 * Verbs (#246): what a speaker does, as the sequence of daemon calls it takes, written once over
 * the typed client (`DaemonClient.ts`). A `Verbs` is built once per speaker (the user's shell, an
 * agent's shell, an adapter's Thread, or a hook) and attaches that speaker's credentials to every
 * call, so no verb takes a sender.
 *
 * One path (#621) sends any operation that carries the sender: `command` and `query` add the
 * speaker's credentials, resolve the address, make the call, and hand back the result, with the
 * Thread a reference resolved to. The type checker refuses an operation whose payload or input
 * has no `from` for an agent's credentials, so the path needs no run-time list of them; an
 * operation without one is attributed by its connection alone and goes on the plain client. The
 * other half is the lint rule `regent/sender-through-verbs` (#641): outside this module, no client
 * builds or reads an agent's credentials, or sends an operation that carries them on the plain
 * client, but the adapter's own transport. The
 * one-call verbs (send, stop, rename, settle, unsettle, attach and its dry run, detach, message
 * the human, show a Request, list Requests) are each one call over the path; the composed verbs
 * (answer, archive, unarchive, create) use its sender and resolution. Each returns a
 * structured outcome or a typed error, and its callers (the CLI, the agent tools, the tests) word
 * them: the CLI addresses "you", agent text says "the human". The daemon's operations are
 * unchanged; a verb only composes them.
 *
 * Prior art, t3code at commit 73c1866: its `t3 thread` CLI signs in as an MCP client and calls the
 * agents' own tools (`apps/server/src/cli/thread.ts:211-245`), so each verb's sequence lives once,
 * on the server, in `OrchestratorMcpService` (`apps/server/src/mcp/OrchestratorMcpService.ts:182`),
 * which takes the caller's scope on every call. Deviation: regent keeps the daemon's operations as
 * they are, so an older client still works against a newer daemon, and composes them on the client
 * side; the speaker is bound when the module is built, not passed per call.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { AgentCredentials } from "../adapters/agentIdentity.ts";
import { isArchived, isLive } from "../fleet/scope.ts";
import {
  AttachDryRun,
  type AttachResult,
  type DetachRequestResult,
  ThreadAttach,
  ThreadDetach,
} from "../attach/operations.ts";
import { HumanReceive, type HumanReceiveResult } from "../attention/operations.ts";
import {
  type DeliveryMode,
  MessageSend,
  messagePayload,
  type SendResult,
} from "../headless/operations.ts";
import type {
  CommandOperation,
  InputOf,
  PayloadOf,
  QueryOperation,
  ResultOf,
} from "../engine/Operation.ts";
import { ProtocolError } from "../protocol.ts";
import {
  type AnswerResult,
  type BatchView,
  QuestionAnswer,
  RequestGet,
  RequestList,
  type RequestView,
  type StopResult,
  ThreadStop,
} from "../requests/operations.ts";
import {
  type ArchiveDetaching,
  type ArchiveDone,
  Fleet,
  type SettleResult,
  type SetResult,
  type UnarchiveResult,
  type UnsettleResult,
  type CreatedChild,
  type CreateResult,
  type CreateTargetInput,
  createPayload,
  isAmbiguousNameReason,
  type SingleCreateResult,
  ThreadCreate,
  ThreadArchive,
  ThreadRename,
  ThreadResolve,
  ThreadSettle,
  ThreadSet,
  ThreadUnarchive,
  ThreadUnsettle,
  type ThreadView,
} from "../threads/operations.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import {
  type FailedTarget,
  finishCreate,
  type FinishedCreate,
  settledWorkspace,
  WorkspaceFailed,
} from "../workspaces/awaitWorkspace.ts";
import { CallFailed, ConnectionLost } from "./Connection.ts";
import { type CallError, type DaemonClient, UnreadableResult } from "./DaemonClient.ts";

/** Who a `Verbs` speaks for. */
export type Speaker =
  /**
   * The user, or an agent's shell that cannot show which Thread it is (#771): it runs as the
   * user's, and the daemon records it as an unidentified agent.
   */
  | { readonly kind: "human"; readonly unidentifiedAgent?: true }
  /** A hook's run: its credential travels in the connection's `hello` (ADR-0015). */
  | { readonly kind: "hook"; readonly credential: string }
  /**
   * A Thread's agent. An adapter learns its harness session after it starts and keeps it as the
   * harness switches sessions, so the credentials are read at each verb; undefined until then.
   */
  | {
      readonly kind: "agent";
      readonly threadId: string;
      readonly credentials: () => AgentCredentials | undefined;
    };

export type AgentSpeaker = Extract<Speaker, { readonly kind: "agent" }>;

/**
 * An agent's speaker from what its adapter or shell holds. The credentials are built here, at each
 * call, so no client builds them (#641); the adapter's transport reads them from the speaker.
 */
export const agentSpeaker = (agent: {
  readonly threadId: string;
  readonly token: string;
  /** The harness session now, undefined until the adapter learns it. */
  readonly session: () => string | undefined;
}): AgentSpeaker => ({
  kind: "agent",
  threadId: agent.threadId,
  credentials: () => {
    const session = agent.session();
    return session === undefined
      ? undefined
      : { threadId: agent.threadId, token: agent.token, session };
  },
});

/** Whether the user speaks, not an agent or a hook: only what they look at counts as read or seen. */
export const isHuman = (speaker: Speaker): boolean =>
  speaker.kind === "human" && speaker.unidentifiedAgent !== true;

/** What a speaker's connection says in its `hello`: a hook's credential, an unidentified agent, or nothing. */
export interface Hello {
  readonly hook?: { readonly credential: string };
  readonly unidentifiedAgent?: true;
}

/** Where a bare Thread name is looked up: a project by name, or the one whose directory holds `cwd`. */
export interface Where {
  readonly cwd?: string;
  readonly project?: string;
}

/** A Thread as its speaker names it: an id, `project:name`, or a name looked up `where`. */
export interface ThreadReference {
  readonly ref: string;
  /** Omitted: an agent looks in its own project, the user and a hook in every project. */
  readonly where?: Where | undefined;
}

/** An agent speaker whose adapter does not know its harness session yet. */
class SessionUnknown extends Schema.TaggedError<SessionUnknown>()("SessionUnknown", {}) {
  override get message(): string {
    return "The adapter does not know its harness session yet.";
  }
}

/** This speaker may not use this verb, as a hook may not answer a question. */
export class WrongSpeaker extends Schema.TaggedError<WrongSpeaker>()("WrongSpeaker", {
  verb: Schema.String,
  speaker: Schema.Literals(["human", "hook", "agent"]),
}) {
  override get message(): string {
    return `A ${this.speaker} cannot ${this.verb}.`;
  }
}

/** The reference names something the speaker can see, but not a question. */
export class NoSuchQuestion extends Schema.TaggedError<NoSuchQuestion>()("NoSuchQuestion", {
  reference: Schema.String,
}) {
  override get message(): string {
    return `${this.reference} is not a question.`;
  }
}

/**
 * The reference resolves to no live Thread: no such name or id, or a project that is unknown or
 * that `where` does not give. `error` is the daemon's rejection, saying which.
 */
export class ThreadNotFound extends Schema.TaggedError<ThreadNotFound>()("ThreadNotFound", {
  reference: Schema.String,
  error: ProtocolError,
}) {
  override get message(): string {
    return this.error.message;
  }
}

/** The reference is a bare name live in several projects; `error` is the daemon's rejection. */
export class AmbiguousThread extends Schema.TaggedError<AmbiguousThread>()("AmbiguousThread", {
  reference: Schema.String,
  error: ProtocolError,
}) {
  override get message(): string {
    return this.error.message;
  }
}

export type ResolveError = ThreadNotFound | AmbiguousThread;

const CallErrors = [CallFailed, ConnectionLost, UnreadableResult] as const;

/** A create's, set's, or unarchive's `parent` did not resolve, so the verb changed nothing. */
export class ParentUnresolved extends Schema.TaggedError<ParentUnresolved>()("ParentUnresolved", {
  reference: Schema.String,
  error: Schema.Union([ThreadNotFound, AmbiguousThread, ...CallErrors]),
}) {
  override get message(): string {
    return this.error.message;
  }
}

/**
 * The create was made, but waiting for its isolated workspace failed, so how it ended is
 * unknown: a retry with the same command id learns it.
 */
class CreateUnfinished extends Schema.TaggedError<CreateUnfinished>()("CreateUnfinished", {
  error: Schema.Union(CallErrors),
}) {
  override get message(): string {
    return this.error.message;
  }
}

export interface AnswerInput {
  /** The question's id, as `regent requests` or `regent inbox` shows it. */
  readonly questionId: string;
  readonly answer: string;
  /** Stable across retries of the same answer. Defaults to a fresh id. */
  readonly commandId?: string | undefined;
}

export interface SendInput {
  readonly to: ThreadReference;
  readonly body: string;
  readonly mode?: DeliveryMode | undefined;
  readonly afterMs?: number | undefined;
  /** Stable across retries of the same Message. Defaults to a fresh id. */
  readonly commandId?: string | undefined;
}

export interface MessageHumanInput {
  readonly body: string;
  readonly commandId?: string | undefined;
}

export interface CreateInput extends Omit<CreateTargetInput, "parent" | "attach"> {
  /**
   * Where a Thread with no parent is created: a project, or the one whose directory holds `cwd`.
   * A child with a parent is created in the parent's project.
   */
  readonly where?: Where | undefined;
  /**
   * The child's parent, in any project. Omitted: the creator, so an agent is the parent unless the
   * role sets `parent = "none"` (#852), and the user's or a hook's Thread has none. An agent finds
   * a bare name in its own project unless `where` names one (#226). `null`: no parent, whoever
   * creates it (#771).
   */
  readonly parent?: ThreadReference | null | undefined;
  /**
   * Opens each new Thread's TUI through its layout (#830): true sets, false clears, the role's
   * `attach`. Omitted: the role's.
   */
  readonly attach?: boolean | undefined;
  /** How each attach this create makes is asked for: its origin, focus, `--here`, or layout. */
  readonly attachAsk?: AttachAsk | undefined;
  /** Several targets as one batch; the fields above are every target's defaults. */
  readonly targets?: ReadonlyArray<CreateTargetInput> | undefined;
  readonly wake?: string | undefined;
  readonly commandId?: string | undefined;
  /** Role fields go in `overrides`: these refuse a spread object that sets them flat. */
  readonly harness?: never;
  readonly model?: never;
  readonly effort?: never;
  readonly permissionMode?: never;
}

export interface StopInput {
  readonly thread: ThreadReference;
  /** Why. The stopped Threads and their requesters are told. */
  readonly reason?: string | undefined;
  readonly commandId?: string | undefined;
}

export interface RenameInput {
  readonly thread: ThreadReference;
  readonly name: string;
}

export interface ArchiveInput {
  readonly thread: ThreadReference;
  /** Archive only when the Thread and its subtree are idle; otherwise change nothing. */
  readonly ifIdle?: boolean | undefined;
  /**
   * A hook's or an agent's archive closes the TUIs of attached Threads, even one the user opened
   * or typed in. The user's archive closes them without it.
   */
  readonly force?: boolean | undefined;
}

/** How long an archive waits for the TUIs it closed to exit: the wrapper kills one after 10s. */
const ARCHIVE_DETACH_TIMEOUT = Duration.seconds(30);

/** How long a timed-out archive waits for the daemon to say which Threads are archived. */
const ARCHIVED_LOOKUP_TIMEOUT = Duration.seconds(5);

/**
 * The TUIs an archive closed did not exit in time, so the archive archived nothing. Another
 * command, such as a `post-detach` hook's archive, may have archived some meanwhile (#738).
 */
class StillAttached extends Schema.TaggedError<StillAttached>()("StillAttached", {
  /** `project:name` of each Thread still attached. */
  threads: Schema.Array(Schema.String),
  /** `project:name` of each Thread whose TUI the archive closed that is archived now. */
  archivedMeanwhile: Schema.Array(Schema.String),
  /** Whether the daemon told whether each of those Threads is archived. */
  known: Schema.Boolean,
}) {
  override get message(): string {
    const names = this.threads.join(", ");
    const one = this.threads.length === 1;
    const timedOut = `${names} ${one ? "is" : "are"} still attached: ${one ? "its TUI" : "their TUIs"} did not close within ${Duration.toSeconds(ARCHIVE_DETACH_TIMEOUT)} seconds`;
    const close = `Close ${one ? "it" : "them"}, then archive again.`;
    if (this.known && this.archivedMeanwhile.length === 0) {
      return `${timedOut}, so nothing was archived. ${close}`;
    }
    const meanwhile =
      this.archivedMeanwhile.length === 0
        ? ""
        : ` Meanwhile, another command or a hook archived ${this.archivedMeanwhile.join(", ")}.`;
    return `${timedOut}, so this archive archived nothing. ${close}${meanwhile}`;
  }
}

export interface SettleInput {
  readonly thread: ThreadReference;
  /** Settle only when the Thread has nothing outstanding; otherwise change nothing. */
  readonly ifIdle?: boolean | undefined;
}

export interface UnsettleInput {
  readonly thread: ThreadReference;
}

/** A Thread's new parent (#850), found as a create's is; null for none, omitted to leave it. */
type NewParent = ThreadReference | null | undefined;

export interface UnarchiveInput {
  /** An archived Thread's name no longer resolves: name it by id. */
  readonly thread: ThreadReference;
  /** Brings it back under this Thread instead of its old parent, which may stay archived. */
  readonly parent?: NewParent;
}

export interface SetInput extends Omit<PayloadOf<typeof ThreadSet>, "from" | "parent"> {
  readonly thread: ThreadReference;
  readonly parent?: NewParent;
}

/** How an attach is asked for. */
export interface AttachAsk {
  /** The Rex block the attach is asked from (GLOSSARY: Origin), which the layout may use. */
  readonly origin?: string | undefined;
  /** Whether the layout takes focus. Omitted: the daemon's default for this speaker. */
  readonly focus?: boolean | undefined;
  /**
   * The caller runs the TUI in its own terminal, so no layout opens; it then claims the attach
   * (`attach/wrapper.ts`). The daemon refuses it from anyone but the user.
   */
  readonly here?: boolean | undefined;
  /** A named layout for this attach (#782), over the Thread's own and its project's. */
  readonly layout?: string | undefined;
}

/** A Thread a create made, with its TUI's attach when it was attached at creation. */
export type CreatedChildAttached = CreatedChild & { readonly attached?: AttachResult };

/** A single-target create, its workspace made and its TUI asked for. */
export type CreatedOne = SingleCreateResult & {
  readonly attached?: AttachResult;
  /**
   * The parent the create was addressed to; undefined for none, or when the creator was only the
   * default and a role's `parent = "none"` displaced it (#852).
   */
  readonly parentId: string | undefined;
};

/**
 * What a create returns once every workspace is made and every attach asked for: in a batch,
 * each target is its child or how it failed.
 */
export type Created =
  | CreatedOne
  | (Omit<Extract<FinishedCreate, { readonly children: unknown }>, "children"> & {
      readonly children: ReadonlyArray<CreatedChildAttached | FailedTarget>;
      readonly parentId: string | undefined;
    });

export interface AttachInput extends AttachAsk {
  readonly thread: ThreadReference;
}

export interface DetachInput {
  readonly thread: ThreadReference;
  /** A hook's detach of a TUI that is the user's. The daemon refuses it from an agent. */
  readonly force?: boolean | undefined;
}

export interface ListRequestsInput {
  /** Requests that ended, too. */
  readonly all?: boolean | undefined;
}

/** A reference the daemon finds no Request for, or may not show this speaker, is its rejection. */
export type AnswerError = WrongSpeaker | SessionUnknown | NoSuchQuestion | CallError;
export type SendError = SessionUnknown | ResolveError | CallError;
export type MessageHumanError = WrongSpeaker | SessionUnknown | CallError;
/**
 * An attach that fails is the daemon's rejection, even after the Thread is created. An isolated
 * workspace that could not be made is `WorkspaceFailed`, and the Thread is archived.
 */
export type CreateError =
  | SessionUnknown
  | ParentUnresolved
  | WorkspaceFailed
  | CreateUnfinished
  | CallError;
export type StopError = SessionUnknown | ResolveError | CallError;
export type RenameError = SessionUnknown | ResolveError | CallError;
export type ArchiveError = SessionUnknown | ResolveError | StillAttached | CallError;
export type SettleError = SessionUnknown | ResolveError | CallError;
export type UnarchiveError =
  | SessionUnknown
  | ResolveError
  | ParentUnresolved
  | WorkspaceFailed
  | CallError;
export type SetError = SessionUnknown | ResolveError | ParentUnresolved | CallError;
export type AttachError = SessionUnknown | ResolveError | CallError;
export type RequestsError = SessionUnknown | CallError;

/**
 * Whether `P`, an operation's payload or input, carries the sender: a `from`, required or
 * optional, that is an agent's credentials. A project rename's `from` is a project's name.
 */
type CarriesSender<P> = P extends unknown
  ? "from" extends keyof P
    ? [Exclude<P["from" & keyof P], undefined>] extends [AgentCredentials]
      ? true
      : false
    : false
  : never;

/**
 * Nothing for an operation that carries the sender; `never`, which refuses it, for any other. An
 * operation widened to the catalogue's base type has an `any` payload, and is refused too.
 */
type SenderGuard<P> = 0 extends 1 & P ? never : [CarriesSender<P>] extends [true] ? unknown : never;

/** Nothing for a query whose input takes a Thread id; `never`, which refuses it, for any other. */
type ThreadIdGuard<I> = 0 extends 1 & I ? never : "threadId" extends keyof I ? unknown : never;

/** A payload or input as its caller gives it: without the sender, which the path adds. */
export type Unsent<P> = P extends unknown ? Omit<P, "from"> : never;

/** Where a command goes. Omitted: nowhere, for a command addressed to no Thread. */
export type Address =
  /** A Thread reference, resolved as `ThreadReference` says. */
  | { readonly reference: ThreadReference }
  /**
   * The speaker's own Thread, which only an agent has. `own` names the verb, for the
   * `WrongSpeaker` the user or a hook gets.
   */
  | { readonly own: string }
  /** A Thread id in hand, sent as it is. */
  | { readonly threadId: string };

/** What the path's call returns: the result, and the Thread a reference resolved to. */
export type Sent<Result, A> = A extends { readonly reference: ThreadReference }
  ? { readonly thread: ThreadView; readonly result: Result }
  : { readonly result: Result };

/** The path's errors that `A` adds: a reference's, or a speaker's that has no own Thread. */
export type AddressError<A> = A extends { readonly reference: ThreadReference }
  ? ResolveError
  : A extends { readonly own: string }
    ? WrongSpeaker
    : never;

/** The path's one error set, less what an address it was not given would add. */
export type PathError<A> = SessionUnknown | AddressError<A> | CallError;

export interface CommandOptions<A extends Address | undefined> {
  readonly to?: A;
  /** Stable across retries of the same command. Defaults to a fresh id. */
  readonly commandId?: string | undefined;
}

/** What the path reaches before its call: the sender, the connection, and the Thread addressed. */
type Reached<A> = {
  readonly from: { readonly from?: AgentCredentials };
  readonly client: DaemonClient;
  readonly threadId?: string;
} & (A extends { readonly reference: ThreadReference }
  ? { readonly threadId: string; readonly thread: ThreadView }
  : { readonly thread?: undefined });

/** A query's input without the Thread id that its reference fills in. */
type Unaddressed<I> = I extends unknown ? Omit<I, "threadId"> : never;

/** Sends an operation that carries the sender, as this speaker (#621). */
export interface Path<E, R> {
  /** Dispatches a command, to `to` when given. */
  readonly command: <Op extends CommandOperation, const A extends Address | undefined = undefined>(
    operation: Op & SenderGuard<PayloadOf<Op>>,
    payload: Unsent<PayloadOf<Op>>,
    options?: CommandOptions<A>,
  ) => Effect.Effect<Sent<ResultOf<Op>, A>, PathError<A> | E, R>;
  /** Asks a query; given a Thread reference, the path fills the input's `threadId` in. */
  readonly query: {
    <Op extends QueryOperation>(
      operation: Op & SenderGuard<InputOf<Op>>,
      input: Unsent<InputOf<Op>>,
    ): Effect.Effect<Sent<ResultOf<Op>, undefined>, PathError<undefined> | E, R>;
    <Op extends QueryOperation>(
      operation: Op & SenderGuard<InputOf<Op>> & ThreadIdGuard<InputOf<Op>>,
      input: Unaddressed<Unsent<InputOf<Op>>>,
      thread: ThreadReference,
    ): Effect.Effect<
      Sent<ResultOf<Op>, { readonly reference: ThreadReference }>,
      PathError<{ readonly reference: ThreadReference }> | E,
      R
    >;
  };
}

export interface Verbs<E, R> extends Path<E, R> {
  /**
   * An agent's own project, where its bare names are found; learned once. The user and a hook have
   * none.
   */
  readonly home: Effect.Effect<string, WrongSpeaker | CallError | E, R>;
  /** Answers a question; the first answer, the parent's or the user's, wins. */
  readonly answer: (input: AnswerInput) => Effect.Effect<AnswerResult, AnswerError | E, R>;
  /** Sends a Thread a Message; the daemon's result says how it was delivered. */
  readonly send: (
    input: SendInput,
  ) => Effect.Effect<{ readonly thread: ThreadView; readonly sent: SendResult }, SendError | E, R>;
  /** An agent's Message to the human's inbox. */
  readonly messageHuman: (
    input: MessageHumanInput,
  ) => Effect.Effect<HumanReceiveResult, MessageHumanError | E, R>;
  /** Stops a Thread and every Thread below it. */
  readonly stop: (
    input: StopInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly stopped: StopResult },
    StopError | E,
    R
  >;
  /** Renames a Thread. */
  readonly rename: (
    input: RenameInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly renamed: typeof ThreadRename.result.Type },
    RenameError | E,
    R
  >;
  /** Archives a Thread and every Thread below it. */
  readonly archive: (input: ArchiveInput) => Effect.Effect<
    {
      readonly thread: ThreadView;
      readonly archived: ArchiveDone;
      /** The attached Threads whose TUIs the archive closed first, children first. */
      readonly detached: ReadonlyArray<ArchiveDetaching>;
    },
    ArchiveError | E,
    R
  >;
  /** Settles a Thread: done for now (#511). */
  readonly settle: (
    input: SettleInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly settled: SettleResult },
    SettleError | E,
    R
  >;
  /**
   * Brings an archived Thread back (#566), and waits while its workspace is made again: a
   * workspace that could not be made is `WorkspaceFailed`, and the Thread is archived again.
   */
  readonly unarchive: (input: UnarchiveInput) => Effect.Effect<
    {
      readonly thread: ThreadView;
      readonly unarchived: UnarchiveResult;
      /** Its workspace was gone and is made again. */
      readonly workspaceRestored: boolean;
    },
    UnarchiveError | E,
    R
  >;
  /** Changes a Thread's harness (#851), model, effort, permission mode, or parent (#850). */
  readonly set: (
    input: SetInput,
  ) => Effect.Effect<{ readonly thread: ThreadView; readonly set: SetResult }, SetError | E, R>;
  /** Puts a settled Thread back in play (#511). */
  readonly unsettle: (
    input: UnsettleInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly unsettled: UnsettleResult },
    SettleError | E,
    R
  >;
  /**
   * Creates a Thread, or several as a batch (#830), each with its task as a Request; opens the
   * TUI of each the create attaches, before its Request is sent; and waits for their workspaces.
   */
  readonly create: {
    (
      input: CreateInput & { readonly targets?: undefined },
    ): Effect.Effect<CreatedOne, CreateError | E, R>;
    (input: CreateInput): Effect.Effect<Created, CreateError | E, R>;
  };
  /** Opens a Thread's TUI, or focuses or reports the one already open. */
  readonly attach: (
    input: AttachInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly attached: AttachResult },
    AttachError | E,
    R
  >;
  /** What an attach would ask its layout now, without attaching. */
  readonly attachDryRun: (
    input: Omit<AttachInput, "here">,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly dryRun: typeof AttachDryRun.result.Type },
    AttachError | E,
    R
  >;
  /** Closes a Thread's TUI, which detaches it back to headless. */
  readonly detach: (
    input: DetachInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly detached: DetachRequestResult },
    AttachError | E,
    R
  >;
  /** One Request or batch, by id. */
  readonly showRequest: (
    requestId: string,
  ) => Effect.Effect<RequestView | BatchView, RequestsError | E, R>;
  /** Open Requests across the fleet, or an agent's own outgoing ones. */
  readonly listRequests: (
    input?: ListRequestsInput,
  ) => Effect.Effect<{ readonly requests: ReadonlyArray<RequestView> }, RequestsError | E, R>;
}

/** The create's children, in target order: one for a single target. */
const createdChildren = (result: CreateResult) =>
  "children" in result ? result.children : [result];

/** `fields` without its undefined values, for a payload whose keys are optional. */
const defined = <T extends object>(fields: T) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const withCommandId = (commandId: string | undefined) =>
  commandId === undefined ? {} : { commandId };

/** `fields` with the speaker's sender in place of any `from` its caller left in. */
const withSender = (fields: object, sender: { readonly from?: AgentCredentials }) => {
  const { from: _left, ...rest } = fields as { readonly from?: unknown };
  return { ...rest, ...sender };
};

/** A path call's result, with the Thread its reference resolved to when it had one. */
const withThread = <Result>(result: Result, thread: ThreadView | undefined) =>
  thread === undefined ? { result } : { thread, result };

/**
 * `connect` is how a verb reaches the daemon, given what the speaker says in `hello`: once per
 * verb, so the CLI connects (or starts the daemon) only after the speaker is allowed, and an
 * adapter reconnects after a lost connection.
 */
export const make = <E = never, R = never>(
  speaker: Speaker,
  connect: (hello: Hello) => Effect.Effect<DaemonClient, E, R>,
): Verbs<E, R> => {
  const daemon = Effect.suspend(() =>
    connect(
      speaker.kind === "hook"
        ? { hook: { credential: speaker.credential } }
        : speaker.kind === "human" && speaker.unidentifiedAgent === true
          ? { unidentifiedAgent: true }
          : {},
    ),
  );

  /** The `from` an agent adds to a payload; the user and a hook add none. */
  const sender = Effect.suspend(() => {
    if (speaker.kind !== "agent") return Effect.succeed({});
    const from = speaker.credentials();
    return from === undefined ? Effect.fail(new SessionUnknown()) : Effect.succeed({ from });
  });

  let homeProject: string | undefined;
  const homeOf = Effect.fn("Verbs.homeOf")(function* (client: DaemonClient, threadId: string) {
    if (homeProject !== undefined) return homeProject;
    const own = yield* client.query(ThreadResolve, { ref: threadId });
    homeProject = own.project;
    return homeProject;
  });

  const home = Effect.suspend((): Effect.Effect<string, WrongSpeaker | CallError | E, R> => {
    if (speaker.kind !== "agent") {
      return Effect.fail(new WrongSpeaker({ verb: "have a home project", speaker: speaker.kind }));
    }
    return Effect.flatMap(daemon, (client) => homeOf(client, speaker.threadId));
  });

  /** The Thread `target` names, looked up in the agent's home project when `inHome`. */
  const resolve = Effect.fn("Verbs.resolve")(function* (
    client: DaemonClient,
    target: ThreadReference,
    inHome: boolean,
  ) {
    const where =
      inHome && speaker.kind === "agent"
        ? { ...target.where, project: yield* homeOf(client, speaker.threadId) }
        : (target.where ?? {});
    return yield* client.query(ThreadResolve, { ...where, ref: target.ref }).pipe(
      Effect.catchTags({
        CallFailed: (failed): Effect.Effect<never, CallFailed | ResolveError> => {
          // Every rejection of a resolve is a reference that resolves to no single live Thread.
          if (failed.error.code !== "rejected") return Effect.fail(failed);
          const fields = { reference: target.ref, error: failed.error };
          return Effect.fail(
            isAmbiguousNameReason(target.ref, failed.error.message)
              ? new AmbiguousThread(fields)
              : new ThreadNotFound(fields),
          );
        },
      }),
    );
  });

  /** The id of the Thread a parent reference names: a bare name is looked up in the agent's home. */
  const parentIdOf = (client: DaemonClient, parent: ThreadReference) =>
    resolve(client, parent, parent.where?.project === undefined).pipe(
      Effect.map(({ id }) => id),
      Effect.mapError((error) => new ParentUnresolved({ reference: parent.ref, error })),
    );

  /** A `NewParent` as the payload carries it. */
  const newParent = Effect.fn("Verbs.newParent")(function* (
    client: DaemonClient,
    parent: NewParent,
  ) {
    if (parent === undefined) return {};
    return { parent: parent === null ? null : yield* parentIdOf(client, parent) };
  });

  /**
   * The speaker's `from`, its connection, and where `address` leads: a Thread id, and the Thread
   * when it was a reference. The speaker's checks come first, so a refused call never connects.
   */
  const reach = <A extends Address | undefined>(
    address: A,
  ): Effect.Effect<Reached<A>, PathError<A> | E, R> =>
    Effect.gen(function* () {
      if (address !== undefined && "own" in address && speaker.kind !== "agent") {
        return yield* new WrongSpeaker({ verb: address.own, speaker: speaker.kind });
      }
      const from = yield* sender;
      const client = yield* daemon;
      if (address === undefined) return { from, client };
      if ("reference" in address) {
        const { reference } = address;
        const thread = yield* resolve(client, reference, reference.where === undefined);
        return { from, client, threadId: thread.id, thread };
      }
      // Only an agent passes the check above.
      if ("own" in address && speaker.kind === "agent") {
        return { from, client, threadId: speaker.threadId };
      }
      return { from, client, threadId: (address as { readonly threadId: string }).threadId };
    }).pipe(Effect.withSpan("Verbs.reach")) as never;

  const command: Path<E, R>["command"] = (operation, payload, options = {}) =>
    Effect.flatMap(reach(options.to), ({ from, client, threadId, thread }) =>
      Effect.map(
        client.dispatch(operation, withSender(payload, from) as PayloadOf<typeof operation>, {
          ...(threadId === undefined ? {} : { threadId }),
          ...withCommandId(options.commandId),
        }),
        (result) => withThread(result, thread),
      ),
    ) as never;

  const query: Path<E, R>["query"] = ((
    operation: QueryOperation,
    input: object,
    reference?: ThreadReference,
  ) =>
    Effect.flatMap(
      reach(reference === undefined ? undefined : { reference }),
      ({ from, client, threadId, thread }) =>
        Effect.map(
          client.query(operation, {
            ...withSender(input, from),
            ...(threadId === undefined ? {} : { threadId }),
          }),
          (result) => withThread(result, thread),
        ),
    )) as never;

  const answer = Effect.fn("Verbs.answer")(function* (input: AnswerInput) {
    // A hook never answers (ADR-0015).
    if (speaker.kind === "hook") {
      return yield* new WrongSpeaker({ verb: "answer a question", speaker: speaker.kind });
    }
    const { from, client } = yield* reach(undefined);
    const question = yield* client.query(RequestGet, { requestId: input.questionId, ...from });
    if ("requests" in question || question.kind !== "question" || question.requesterId === null) {
      return yield* new NoSuchQuestion({ reference: input.questionId });
    }
    // Addressed to the Thread that asked, so two answers take its lock one after the other.
    return yield* client.dispatch(
      QuestionAnswer,
      { questionId: input.questionId, answer: input.answer, ...from },
      { threadId: question.requesterId, ...withCommandId(input.commandId) },
    );
  });

  const send = (input: SendInput) =>
    command(
      MessageSend,
      messagePayload({ body: input.body, mode: input.mode, afterMs: input.afterMs }),
      { to: { reference: input.to }, commandId: input.commandId },
    ).pipe(Effect.map(({ thread, result }) => ({ thread, sent: result })));

  const messageHuman = (input: MessageHumanInput) =>
    command(
      HumanReceive,
      { body: input.body },
      { to: { own: "message the human" }, commandId: input.commandId },
    ).pipe(Effect.map(({ result }) => result));

  const stop = (input: StopInput) =>
    command(ThreadStop, defined({ reason: input.reason }), {
      to: { reference: input.thread },
      commandId: input.commandId,
    }).pipe(Effect.map(({ thread, result }) => ({ thread, stopped: result })));

  const rename = (input: RenameInput) =>
    command(ThreadRename, { name: input.name }, { to: { reference: input.thread } }).pipe(
      Effect.map(({ thread, result }) => ({ thread, renamed: result })),
    );

  /**
   * Waits until no Thread in `waiting` is attached, as the fleet shows them, deleting each as it
   * detaches; a Thread archived, or gone from the fleet, waits no more. A settled Thread is live and
   * keeps its TUI, so it waits (#689). A `dropped` marker is followed by a fresh snapshot.
   */
  const detachedAll = (client: DaemonClient, waiting: Set<string>) => {
    const ids = [...waiting];
    const see = (thread: ThreadView) => {
      if (!ids.includes(thread.id)) return;
      if (thread.mode === "attached" && isLive(thread)) waiting.add(thread.id);
      else waiting.delete(thread.id);
    };
    return client.subscribe(Fleet, {}).pipe(
      Stream.takeUntil((event) => {
        if (event.type === "dropped") return false;
        if (event.type === "snapshot") {
          for (const id of ids) {
            if (!event.threads.some((thread) => thread.id === id)) waiting.delete(id);
          }
        } else {
          for (const id of event.removed) waiting.delete(id);
        }
        event.threads.forEach(see);
        return waiting.size === 0;
      }),
      Stream.runDrain,
    );
  };

  /**
   * Archive (#513): the daemon closes the TUIs of attached Threads in the subtree, and the archive
   * runs again once they have detached, so the subtree is still archived in one transaction.
   */
  const archive = Effect.fn("Verbs.archive")(function* (input: ArchiveInput) {
    const { from, client, thread } = yield* reach({ reference: input.thread });
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(ARCHIVE_DETACH_TIMEOUT);
    const detached: Array<ArchiveDetaching> = [];
    for (let retry = false; ; retry = true) {
      const archived = yield* client.dispatch(
        ThreadArchive,
        {
          ...defined({
            ifIdle: input.ifIdle === true ? true : undefined,
            force: input.force === true ? true : undefined,
            retry: retry ? true : undefined,
          }),
          detach: true,
          ...from,
        },
        { threadId: thread.id },
      );
      if (archived.outcome !== "detaching") return { thread, archived, detached };
      for (const closing of archived.detaching) {
        if (!detached.some((seen) => seen.id === closing.id)) detached.push(closing);
      }
      const waiting = new Set(archived.detaching.map((closing) => closing.id));
      const left = deadline - (yield* Clock.currentTimeMillis);
      const waited = yield* detachedAll(client, waiting).pipe(
        Effect.timeoutOption(Duration.millis(Math.max(0, left))),
      );
      if (Option.isNone(waited)) {
        // The fleet stream may lag the daemon: a post-detach hook's archive of a Thread whose
        // TUI closed may not have reached it yet (#738). None is a lookup that failed.
        const lookups = yield* Effect.forEach(detached, (closing) =>
          client.query(ThreadResolve, { ref: closing.id }).pipe(
            Effect.map(isArchived),
            Effect.timeoutOption(ARCHIVED_LOOKUP_TIMEOUT),
            Effect.orElseSucceed(() => Option.none<boolean>()),
          ),
        );
        const archivedMeanwhile = detached.filter((_, index) =>
          Option.getOrElse(lookups[index]!, () => false),
        );
        const stillAttached = archived.detaching.filter(
          (closing) => waiting.has(closing.id) && !archivedMeanwhile.includes(closing),
        );
        // An archived Thread holds no TUI, so with none left the archive can still succeed.
        if (stillAttached.length === 0) continue;
        return yield* new StillAttached({
          threads: stillAttached.map((closing) => closing.thread),
          archivedMeanwhile: archivedMeanwhile.map((closing) => closing.thread),
          known: lookups.every(Option.isSome),
        });
      }
    }
  });

  const settle = (input: SettleInput) =>
    command(ThreadSettle, input.ifIdle === true ? { ifIdle: true } : {}, {
      to: { reference: input.thread },
    }).pipe(Effect.map(({ thread, result }) => ({ thread, settled: result })));

  const unarchive = Effect.fn("Verbs.unarchive")(function* (input: UnarchiveInput) {
    const { from, client, thread } = yield* reach({ reference: input.thread });
    const unarchived = yield* client.dispatch(
      ThreadUnarchive,
      { ...(yield* newParent(client, input.parent)), ...from },
      { threadId: thread.id },
    );
    const view = unarchived.thread;
    if (view.workspace.state !== "creating")
      return { thread, unarchived, workspaceRestored: false };
    const status = yield* settledWorkspace(client.subscribe, thread.id);
    if (status.state !== "ready") {
      return yield* new WorkspaceFailed({
        reason:
          status.reason ??
          `${qualifiedName(view)} was archived again before its workspace was ready.`,
      });
    }
    return {
      thread,
      workspaceRestored: true,
      unarchived: {
        ...unarchived,
        thread: {
          ...view,
          cwd: status.path,
          workspace: { ...view.workspace, path: status.path, state: status.state },
        },
      },
    };
  });

  const set = Effect.fn("Verbs.set")(function* (input: SetInput) {
    const { thread: reference, parent, ...settings } = input;
    const { from, client, thread } = yield* reach({ reference });
    const result = yield* client.dispatch(
      ThreadSet,
      { ...settings, ...(yield* newParent(client, parent)), ...from },
      { threadId: thread.id },
    );
    return { thread, set: result };
  });

  const unsettle = (input: UnsettleInput) =>
    command(ThreadUnsettle, {}, { to: { reference: input.thread } }).pipe(
      Effect.map(({ thread, result }) => ({ thread, unsettled: result })),
    );

  /** An attach's payload: only what was asked, so the daemon applies its own defaults. */
  const attachAsk = (ask: AttachAsk) =>
    defined({ origin: ask.origin, focus: ask.focus, here: ask.here, layout: ask.layout });

  const create = Effect.fn("Verbs.create")(function* (input: CreateInput) {
    const { where, parent, targets, wake, commandId, attachAsk: asked, ...defaults } = input;
    const { from, client } = yield* reach(undefined);
    // An agent's outcome is read against its home project: learn it before anything is created.
    if (speaker.kind === "agent") yield* homeOf(client, speaker.threadId);
    const noParent = parent === null;
    const parentDefaulted = parent === undefined && speaker.kind === "agent";
    // A parent no target takes is not looked up, so a missing one blocks nothing (#777).
    const everyTargetPlaced =
      targets !== undefined &&
      targets.length > 0 &&
      targets.every((target) => target.parent !== undefined);
    const addressedTo =
      parent === null
        ? undefined
        : parent !== undefined && !everyTargetPlaced
          ? yield* parentIdOf(client, parent)
          : speaker.kind === "agent"
            ? speaker.threadId
            : undefined;
    // A target's own parent is found as the call's is, and sent as its id (#773).
    const resolvedTargets =
      targets === undefined
        ? undefined
        : yield* Effect.forEach(targets, (target) =>
            typeof target.parent !== "string"
              ? Effect.succeed(target)
              : resolve(
                  client,
                  { ref: target.parent, ...(where === undefined ? {} : { where }) },
                  where?.project === undefined,
                ).pipe(
                  Effect.map(({ id }) => ({ ...target, parent: id })),
                  Effect.mapError(
                    (error) => new ParentUnresolved({ reference: target.parent as string, error }),
                  ),
                ),
          );
    const started = yield* client.dispatch(
      ThreadCreate,
      createPayload({
        ...defaults,
        where,
        targets: resolvedTargets,
        wake,
        noParent,
        parentDefaulted,
        // Where the TUI opens means nothing without an attach, the call's or the role's (#833).
        needsAttach: asked?.here === true || asked?.layout !== undefined,
        ...from,
      }),
      {
        ...(addressedTo === undefined ? {} : { threadId: addressedTo }),
        ...withCommandId(commandId),
      },
    );
    const parentId =
      parentDefaulted &&
      !everyTargetPlaced &&
      !createdChildren(started).some((child) => child.thread.parent === addressedTo)
        ? undefined
        : addressedTo;
    // Each Thread the create attaches has its Request held until this attach begins, so it is
    // born in its TUI (#830). One whose workspace is still being made waits for it in the attach.
    const ask = attachAsk(asked ?? {});
    const attached = new Map<string, AttachResult>();
    // Every Thread's attach is tried, so one refused (its workspace failed first, say) leaves no
    // other's Request held; the first refusal is the call's failure once all have been tried.
    const refusals = [];
    for (const child of createdChildren(started)) {
      if (child.attach !== true) continue;
      const result = yield* Effect.result(
        client.dispatch(ThreadAttach, { ...ask, ...from }, { threadId: child.thread.id }),
      );
      if (result._tag === "Success") attached.set(child.thread.id, result.success);
      else refusals.push(result.failure);
    }
    if (refusals[0] !== undefined) return yield* refusals[0];
    // An isolated workspace is made after the create commits: wait for it, on a connection
    // reopened if another call lost this one meanwhile, as an adapter's calls share theirs.
    const creating = createdChildren(started).some((child) => child.workspace.state === "creating");
    const waiting = creating ? yield* daemon : client;
    const finished = yield* finishCreate(waiting.subscribe, started).pipe(
      Effect.catchTags({
        CallFailed: (error) => Effect.fail(new CreateUnfinished({ error })),
        ConnectionLost: (error) => Effect.fail(new CreateUnfinished({ error })),
        UnreadableResult: (error) => Effect.fail(new CreateUnfinished({ error })),
      }),
    );
    const withAttach = <C extends { readonly thread: { readonly id: string } }>(child: C) => {
      const result = attached.get(child.thread.id);
      return result === undefined ? child : { ...child, attached: result };
    };
    if (!("children" in finished)) {
      return { ...withAttach(finished), parentId } satisfies Created;
    }
    return {
      ...finished,
      children: finished.children.map((child) => ("failed" in child ? child : withAttach(child))),
      parentId,
    } satisfies Created;
  });

  const attach = (input: AttachInput) => {
    const { thread: target, ...ask } = input;
    return command(ThreadAttach, attachAsk(ask), { to: { reference: target } }).pipe(
      Effect.map(({ thread, result }) => ({ thread, attached: result })),
    );
  };

  const attachDryRun = (input: Omit<AttachInput, "here">) => {
    const { thread: target, ...ask } = input;
    return query(AttachDryRun, attachAsk(ask), target).pipe(
      Effect.map(({ thread, result }) => ({ thread, dryRun: result })),
    );
  };

  const detach = (input: DetachInput) =>
    command(ThreadDetach, input.force === true ? { force: true } : {}, {
      to: { reference: input.thread },
    }).pipe(Effect.map(({ thread, result }) => ({ thread, detached: result })));

  const showRequest = (requestId: string) =>
    query(RequestGet, { requestId }).pipe(Effect.map(({ result }) => result));

  const listRequests = (input: ListRequestsInput = {}) =>
    query(RequestList, defined({ all: input.all })).pipe(Effect.map(({ result }) => result));

  return {
    command,
    query,
    home,
    answer,
    send,
    messageHuman,
    stop,
    rename,
    archive,
    settle,
    unarchive,
    set,
    unsettle,
    create: create as Verbs<E, R>["create"],
    attach,
    attachDryRun,
    detach,
    showRequest,
    listRequests,
  };
};
