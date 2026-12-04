/**
 * Verbs (#246): what a speaker does, as the sequence of daemon calls it takes, written once over
 * the typed client (`DaemonClient.ts`). A `Verbs` is built once per speaker (the user's shell, an
 * agent's shell, an adapter's Thread, or a hook) and attaches that speaker's credentials to every
 * call, so no verb takes a sender. Each verb resolves its Thread reference, dispatches, follows
 * up, and returns a structured outcome or a typed error, and its callers (the CLI, the agent
 * tools, the tests) word them: the CLI addresses "you", agent text says "the human". The daemon's
 * operations are unchanged; a verb only composes them.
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
  type CreateResult,
  Fleet,
  type SettleResult,
  type UnarchiveResult,
  type UnsettleResult,
  type DelegateResult,
  type DelegateTargetInput,
  delegatePayload,
  isAmbiguousNameReason,
  ThreadCreate,
  ThreadArchive,
  ThreadDelegate,
  ThreadRename,
  ThreadResolve,
  ThreadSettle,
  ThreadUnarchive,
  ThreadUnsettle,
  type ThreadView,
} from "../threads/operations.ts";
import type { PermissionMode } from "../threads/vocabulary.ts";
import {
  finishDelegate,
  type FinishedDelegate,
  settledWorkspace,
  WorkspaceFailed,
} from "../workspaces/awaitWorkspace.ts";
import { CallFailed, ConnectionLost } from "./Connection.ts";
import { type CallError, type DaemonClient, UnreadableResult } from "./DaemonClient.ts";

/** Who a `Verbs` speaks for. */
export type Speaker =
  | { readonly kind: "human" }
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

/** What a speaker's connection says in its `hello`: a hook's credential, or nothing. */
export interface Hello {
  readonly hook?: { readonly credential: string };
}

/** Where a bare Thread name is looked up: a project by name, or the one whose directory holds `cwd`. */
export interface Where {
  readonly cwd?: string;
  readonly project?: string;
}

/** A Thread as its speaker names it: an id, `project/name`, or a name looked up `where`. */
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

/** A delegate's `parent` did not resolve, so no child was created. */
export class ParentUnresolved extends Schema.TaggedError<ParentUnresolved>()("ParentUnresolved", {
  reference: Schema.String,
  error: Schema.Union([ThreadNotFound, AmbiguousThread, ...CallErrors]),
}) {
  override get message(): string {
    return this.error.message;
  }
}

/**
 * The delegate was made, but waiting for its isolated workspace failed, so how it ended is
 * unknown: a retry with the same command id learns it.
 */
class DelegateUnfinished extends Schema.TaggedError<DelegateUnfinished>()("DelegateUnfinished", {
  error: Schema.Union(CallErrors),
}) {
  override get message(): string {
    return this.error.message;
  }
}

export interface AnswerInput {
  /** The question's id, as `regent requests` or `regent attention` shows it. */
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

export interface DelegateInput extends DelegateTargetInput {
  /** Where a parentless child is created. A child with a parent is created in the parent's project. */
  readonly where?: Where | undefined;
  /**
   * The child's parent, in any project. Omitted: an agent is the parent, and the user's or a hook's
   * child has none. An agent finds a bare name in its own project unless `where` names one (#226).
   */
  readonly parent?: ThreadReference | undefined;
  /** Several targets as one batch; the fields above are every target's defaults. */
  readonly targets?: ReadonlyArray<DelegateTargetInput> | undefined;
  readonly wake?: string | undefined;
  readonly commandId?: string | undefined;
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

/** The TUIs an archive closed did not exit in time, so nothing was archived. */
class StillAttached extends Schema.TaggedError<StillAttached>()("StillAttached", {
  /** `project/name` of each Thread still attached. */
  threads: Schema.Array(Schema.String),
}) {
  override get message(): string {
    const names = this.threads.join(", ");
    const one = this.threads.length === 1;
    return `${names} ${one ? "is" : "are"} still attached: ${one ? "its TUI" : "their TUIs"} did not close within ${Duration.toSeconds(ARCHIVE_DETACH_TIMEOUT)} seconds, so nothing was archived. Close ${one ? "it" : "them"}, then archive again.`;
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

export interface UnarchiveInput {
  /** An archived Thread's name no longer resolves: name it by id. */
  readonly thread: ThreadReference;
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
}

export interface CreateInput {
  /** Where the Thread is created: a project, or the one whose directory holds `cwd`. */
  readonly where?: Where | undefined;
  readonly name?: string | undefined;
  /** The role to start from; the fields below override it. */
  readonly role?: string | undefined;
  readonly harness?: string | undefined;
  readonly model?: string | undefined;
  /** An agent's own permission mode caps it. */
  readonly permissionMode?: PermissionMode | undefined;
  /** A first Message, from the speaker, which the Thread runs its first turn on. */
  readonly message?: string | undefined;
  /** Opens the new Thread's TUI: a Thread whose TUI can create its session is born there. */
  readonly attach?: AttachAsk | undefined;
}

export interface Created {
  readonly thread: CreateResult;
  /** How the first Message was delivered, when there was one. */
  readonly sent?: SendResult;
  readonly attached?: AttachResult;
}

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
export type DelegateError =
  | SessionUnknown
  | ParentUnresolved
  | WorkspaceFailed
  | DelegateUnfinished
  | CallError;
export type StopError = SessionUnknown | ResolveError | CallError;
export type RenameError = SessionUnknown | ResolveError | CallError;
export type ArchiveError = SessionUnknown | ResolveError | StillAttached | CallError;
export type SettleError = SessionUnknown | ResolveError | CallError;
export type UnarchiveError = SessionUnknown | ResolveError | WorkspaceFailed | CallError;
/** An attach that fails is the daemon's rejection, even after the Thread is created. */
export type CreateError = SessionUnknown | CallError;
export type AttachError = SessionUnknown | ResolveError | CallError;
export type RequestsError = SessionUnknown | CallError;

export interface Verbs<E, R> {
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
  /** Delegates a task to a new child, or several as a batch, once their workspaces are made. */
  readonly delegate: (
    input: DelegateInput,
  ) => Effect.Effect<
    { readonly delegated: FinishedDelegate; readonly parentId: string | undefined },
    DelegateError | E,
    R
  >;
  /** Stops a Thread and every Thread below it. */
  readonly stop: (
    input: StopInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly stopped: StopResult },
    StopError | E,
    R
  >;
  /** Renames a Thread. An agent may rename only its descendants. */
  readonly rename: (
    input: RenameInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly renamed: typeof ThreadRename.result.Type },
    RenameError | E,
    R
  >;
  /** Archives a Thread and every Thread below it. An agent may archive only its descendants. */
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
  /** Settles a Thread: done for now (#511). An agent may settle only its descendants. */
  readonly settle: (
    input: SettleInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly settled: SettleResult },
    SettleError | E,
    R
  >;
  /**
   * Brings an archived Thread back (#566), and waits while its workspace is made again: a
   * workspace that could not be made is `WorkspaceFailed`, and the Thread is archived again. An
   * agent may unarchive only its descendants.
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
  /** Puts a settled Thread back in play (#511). An agent may unsettle only its descendants. */
  readonly unsettle: (
    input: UnsettleInput,
  ) => Effect.Effect<
    { readonly thread: ThreadView; readonly unsettled: UnsettleResult },
    SettleError | E,
    R
  >;
  /**
   * Creates a Thread, then sends its first Message and opens its TUI in the order its harness
   * needs (`regent new`).
   */
  readonly create: (input: CreateInput) => Effect.Effect<Created, CreateError | E, R>;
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
  /** One Request or batch, by id. An agent sees only those it sent or serves. */
  readonly showRequest: (
    requestId: string,
  ) => Effect.Effect<RequestView | BatchView, RequestsError | E, R>;
  /** Open Requests across the fleet, or an agent's own outgoing ones. */
  readonly listRequests: (
    input?: ListRequestsInput,
  ) => Effect.Effect<{ readonly requests: ReadonlyArray<RequestView> }, RequestsError | E, R>;
}

/** The delegate's children, in target order: one for a single target. */
const delegatedChildren = (result: DelegateResult) =>
  "children" in result ? result.children : [result];

/** `fields` without its undefined values, for a payload whose keys are optional. */
const defined = <T extends object>(fields: T) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const withCommandId = (commandId: string | undefined) =>
  commandId === undefined ? {} : { commandId };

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
    connect(speaker.kind === "hook" ? { hook: { credential: speaker.credential } } : {}),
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

  /** The speaker's `from`, its connection, and the Thread `target` names. */
  const addressed = Effect.fn("Verbs.addressed")(function* (target: ThreadReference) {
    const from = yield* sender;
    const client = yield* daemon;
    const thread = yield* resolve(client, target, target.where === undefined);
    return { from, client, thread };
  });

  const answer = Effect.fn("Verbs.answer")(function* (input: AnswerInput) {
    // A hook never answers (ADR-0015).
    if (speaker.kind === "hook") {
      return yield* new WrongSpeaker({ verb: "answer a question", speaker: speaker.kind });
    }
    const from = yield* sender;
    const client = yield* daemon;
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

  const send = Effect.fn("Verbs.send")(function* (input: SendInput) {
    const { from, client, thread } = yield* addressed(input.to);
    const sent = yield* client.dispatch(
      MessageSend,
      messagePayload({ body: input.body, mode: input.mode, afterMs: input.afterMs, ...from }),
      { threadId: thread.id, ...withCommandId(input.commandId) },
    );
    return { thread, sent };
  });

  const messageHuman = Effect.fn("Verbs.messageHuman")(function* (input: MessageHumanInput) {
    if (speaker.kind !== "agent") {
      return yield* new WrongSpeaker({ verb: "message the human", speaker: speaker.kind });
    }
    const from = speaker.credentials();
    if (from === undefined) return yield* new SessionUnknown();
    const client = yield* daemon;
    return yield* client.dispatch(
      HumanReceive,
      { from, body: input.body },
      { threadId: speaker.threadId, ...withCommandId(input.commandId) },
    );
  });

  const delegate = Effect.fn("Verbs.delegate")(function* (input: DelegateInput) {
    const { where, parent, targets, wake, commandId, ...defaults } = input;
    const from = yield* sender;
    const client = yield* daemon;
    // An agent's outcome is read against its home project: learn it before anything is created.
    if (speaker.kind === "agent") yield* homeOf(client, speaker.threadId);
    const parentId =
      parent !== undefined
        ? (yield* resolve(client, parent, parent.where?.project === undefined).pipe(
            Effect.mapError((error) => new ParentUnresolved({ reference: parent.ref, error })),
          )).id
        : speaker.kind === "agent"
          ? speaker.threadId
          : undefined;
    const started = yield* client.dispatch(
      ThreadDelegate,
      delegatePayload({ ...defaults, where, targets, wake, ...from }),
      { ...(parentId === undefined ? {} : { threadId: parentId }), ...withCommandId(commandId) },
    );
    // An isolated workspace is made after the delegate commits: wait for it, on a connection
    // reopened if another call lost this one meanwhile, as an adapter's calls share theirs.
    const creating = delegatedChildren(started).some(
      (child) => child.workspace.state === "creating",
    );
    const waiting = creating ? yield* daemon : client;
    const delegated = yield* finishDelegate(waiting.subscribe, started).pipe(
      Effect.catchTags({
        CallFailed: (error) => Effect.fail(new DelegateUnfinished({ error })),
        ConnectionLost: (error) => Effect.fail(new DelegateUnfinished({ error })),
        UnreadableResult: (error) => Effect.fail(new DelegateUnfinished({ error })),
      }),
    );
    return { delegated, parentId };
  });

  const stop = Effect.fn("Verbs.stop")(function* (input: StopInput) {
    const { from, client, thread } = yield* addressed(input.thread);
    const stopped = yield* client.dispatch(
      ThreadStop,
      { ...(input.reason === undefined ? {} : { reason: input.reason }), ...from },
      { threadId: thread.id, ...withCommandId(input.commandId) },
    );
    return { thread, stopped };
  });

  const rename = Effect.fn("Verbs.rename")(function* (input: RenameInput) {
    const { from, client, thread } = yield* addressed(input.thread);
    const renamed = yield* client.dispatch(
      ThreadRename,
      { name: input.name, ...from },
      { threadId: thread.id },
    );
    return { thread, renamed };
  });

  /**
   * Waits until no Thread in `waiting` is attached, as the fleet shows them, deleting each as it
   * detaches; a Thread gone from the fleet was archived. A `dropped` marker is followed by a fresh
   * snapshot.
   */
  const detachedAll = (client: DaemonClient, waiting: Set<string>) => {
    const ids = [...waiting];
    const see = (thread: ThreadView) => {
      if (!ids.includes(thread.id)) return;
      if (thread.mode === "attached" && thread.archivedAt === null) waiting.add(thread.id);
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
    const { from, client, thread } = yield* addressed(input.thread);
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
        return yield* new StillAttached({
          threads: archived.detaching
            .filter((closing) => waiting.has(closing.id))
            .map((closing) => closing.thread),
        });
      }
    }
  });

  const settle = Effect.fn("Verbs.settle")(function* (input: SettleInput) {
    const { from, client, thread } = yield* addressed(input.thread);
    const settled = yield* client.dispatch(
      ThreadSettle,
      { ...(input.ifIdle === true ? { ifIdle: true } : {}), ...from },
      { threadId: thread.id },
    );
    return { thread, settled };
  });

  const unarchive = Effect.fn("Verbs.unarchive")(function* (input: UnarchiveInput) {
    const { from, client, thread } = yield* addressed(input.thread);
    const unarchived = yield* client.dispatch(
      ThreadUnarchive,
      { ...from },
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
          `${view.project}/${view.name} was archived again before its workspace was ready.`,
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

  const unsettle = Effect.fn("Verbs.unsettle")(function* (input: UnsettleInput) {
    const { from, client, thread } = yield* addressed(input.thread);
    const unsettled = yield* client.dispatch(ThreadUnsettle, { ...from }, { threadId: thread.id });
    return { thread, unsettled };
  });

  /** An attach's payload: only what was asked, so the daemon applies its own defaults. */
  const attachAsk = (ask: AttachAsk) =>
    defined({ origin: ask.origin, focus: ask.focus, here: ask.here });

  const create = Effect.fn("Verbs.create")(function* (input: CreateInput) {
    const { where, message, attach, ...settings } = input;
    const from = yield* sender;
    const client = yield* daemon;
    const thread = yield* client.dispatch(ThreadCreate, {
      ...where,
      ...defined(settings),
      ...(attach === undefined ? {} : { attach: true }),
      ...from,
    });
    const send =
      message === undefined
        ? undefined
        : client.dispatch(MessageSend, messagePayload({ body: message, ...from }), {
            threadId: thread.id,
          });
    let sent: SendResult | undefined;
    let attached: AttachResult | undefined;
    if (attach !== undefined) {
      const attachThread = client.dispatch(
        ThreadAttach,
        { ...attachAsk(attach), ...from },
        { threadId: thread.id },
      );
      // Attach first, so that a Claude or pi Thread is born in its TUI and gets the Message
      // there. A harness whose TUI cannot create a session needs the Message to start one
      // headless first; the daemon's second attach then waits for that session (#363).
      const first = yield* Effect.result(attachThread);
      if (first._tag === "Success") attached = first.success;
      else if (send === undefined) return yield* first.failure;
      else {
        sent = yield* send;
        attached = yield* attachThread;
      }
    }
    if (sent === undefined && send !== undefined) sent = yield* send;
    return { thread, ...defined({ sent, attached }) } satisfies Created;
  });

  const attach = Effect.fn("Verbs.attach")(function* (input: AttachInput) {
    const { thread: target, ...ask } = input;
    const { from, client, thread } = yield* addressed(target);
    const attached = yield* client.dispatch(
      ThreadAttach,
      { ...attachAsk(ask), ...from },
      { threadId: thread.id },
    );
    return { thread, attached };
  });

  const attachDryRun = Effect.fn("Verbs.attachDryRun")(function* (
    input: Omit<AttachInput, "here">,
  ) {
    const { thread: target, ...ask } = input;
    const { from, client, thread } = yield* addressed(target);
    const dryRun = yield* client.query(AttachDryRun, {
      threadId: thread.id,
      ...attachAsk(ask),
      ...from,
    });
    return { thread, dryRun };
  });

  const detach = Effect.fn("Verbs.detach")(function* (input: DetachInput) {
    const { from, client, thread } = yield* addressed(input.thread);
    const detached = yield* client.dispatch(
      ThreadDetach,
      { ...(input.force === true ? { force: true } : {}), ...from },
      { threadId: thread.id },
    );
    return { thread, detached };
  });

  const showRequest = Effect.fn("Verbs.showRequest")(function* (requestId: string) {
    const from = yield* sender;
    const client = yield* daemon;
    return yield* client.query(RequestGet, { requestId, ...from });
  });

  const listRequests = Effect.fn("Verbs.listRequests")(function* (input: ListRequestsInput = {}) {
    const from = yield* sender;
    const client = yield* daemon;
    return yield* client.query(RequestList, { ...defined({ all: input.all }), ...from });
  });

  return {
    home,
    answer,
    send,
    messageHuman,
    delegate,
    stop,
    rename,
    archive,
    settle,
    unarchive,
    unsettle,
    create,
    attach,
    attachDryRun,
    detach,
    showRequest,
    listRequests,
  };
};
