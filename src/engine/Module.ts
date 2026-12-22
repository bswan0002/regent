/**
 * What a domain module plugs into the engine: command deciders, event projectors,
 * effect executors, and read-only queries.
 *
 * The engine owns ordering, idempotency, transactions, and retries. A module owns
 * meaning. Each later ticket (Threads, Messages, lease, ...) adds a module; tests add
 * probe modules. Modules are built with the daemon's `SqlClient`, so their handlers
 * close over it and over any ports they need.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Stream from "effect/Stream";
import type { HookRuns } from "../hooks/HookRuns.ts";
import type { CommandEnvelope } from "../protocol.ts";
import { PermissionMode } from "../threads/vocabulary.ts";
import type { DispatchError, DispatchResult, QueryError } from "./Engine.ts";
import type { EventDefinition, EventPayload } from "./Event.ts";
import type {
  CommandOperation,
  EventOf,
  QueryOperation,
  ResultOf,
  StreamOperation,
} from "./Operation.ts";

/**
 * A hook as the sender of a command (ADR-0015): its name, the causation depth its commands carry
 * (the depth of the event that ran it, plus one), the chain of events and hooks that led here,
 * and the permission mode that caps the Threads it creates.
 */
export interface HookPrincipal {
  readonly name: string;
  readonly depth: number;
  readonly chain: ReadonlyArray<string>;
  /** Absent: the user's, so uncapped. A principal stored before caps (#187) has none. */
  readonly cap?: PermissionMode;
}

export const HookPrincipal: Schema.Codec<HookPrincipal> = Schema.Struct({
  name: Schema.String,
  depth: Schema.Number,
  chain: Schema.Array(Schema.String),
  cap: Schema.optionalKey(PermissionMode),
});

const HOOK_SENDER_PREFIX = "hook:";

/** The principal a hook's Messages, attaches, Threads, and stops are recorded under (ADR-0015). */
export const hookSenderOf = (name: string): `hook:${string}` => `${HOOK_SENDER_PREFIX}${name}`;

/** Whether a recorded principal (a sender, creator, or canceller) is a hook. */
export const isHookSender = (id: string): boolean => id.startsWith(HOOK_SENDER_PREFIX);

export const hookNameOf = (id: string): string => id.slice(HOOK_SENDER_PREFIX.length);

export interface Command<P = unknown> {
  readonly commandId: string;
  readonly type: string;
  readonly threadId: string | undefined;
  readonly payload: P;
  /** The hook that sent it. Absent for the user, agents, and regent itself: depth 0. */
  readonly hook?: HookPrincipal;
  /**
   * Sent from an agent's shell that cannot show which Thread it is (#771): run as the user's,
   * recorded as `UNIDENTIFIED_AGENT`.
   */
  readonly unidentifiedAgent?: true;
}

/** The principal a command from an agent's shell that cannot show its Thread is recorded under (#771). */
export const UNIDENTIFIED_AGENT = "agent:unidentified";

/**
 * Who a command is recorded as having run (#765, #771): the agent's Thread, a hook, an agent that
 * cannot show which Thread it is, or the human.
 */
export const actorOf = (
  command: Pick<Command, "hook" | "unidentifiedAgent">,
  agent: { readonly thread_id: string } | undefined,
): string =>
  agent?.thread_id ??
  (command.hook !== undefined
    ? hookSenderOf(command.hook.name)
    : command.unidentifiedAgent === true
      ? UNIDENTIFIED_AGENT
      : "human");

/** Only `newEvent` (`./Event.ts`) builds a `NewEvent`: no event is recorded without a definition. */
declare const DefinedEvent: unique symbol;

export interface NewEvent {
  readonly [DefinedEvent]: true;
  readonly type: string;
  readonly payload: unknown;
  /**
   * The Thread the event is about, when not the command's: a cascade decides for a whole
   * subtree in one transaction (#50). The command must lock it (`lockThreads`).
   */
  readonly threadId?: string;
}

export interface StoredEvent<P = unknown> {
  readonly type: string;
  readonly payload: P;
  readonly sequence: number;
  readonly commandId: string;
  readonly threadId: string | undefined;
  readonly occurredAt: number;
}

export interface NewEffect {
  /** Deterministic from the command, so a replayed command never enqueues twice. */
  readonly id: string;
  readonly type: string;
  readonly payload: unknown;
  /**
   * Runs it no sooner than this: a timer. Until it is first tried, it does not hold back the
   * Thread's effects that are due before it.
   */
  readonly delayMs?: number;
  /**
   * The Thread whose effect queue it joins, when not the command's (a cascade, #50). Null: no
   * Thread's, so archiving or stopping the command's Thread leaves it be (a paused account's
   * timer, #421).
   */
  readonly threadId?: string | null;
}

export interface Decision<Result = never> {
  /**
   * None: a decider stages its events as it decides (`stage`, #283). The type refuses a returned
   * list, which the engine would never insert.
   */
  readonly events?: never;
  readonly effects?: ReadonlyArray<NewEffect>;
  /**
   * Cancels the target Thread's pending and running effects in the same transaction
   * (t3code `cancelUnsettledEffects`). Omit `effectTypes` to cancel every type.
   */
  readonly cancelPendingEffects?: {
    readonly effectTypes?: ReadonlyArray<string>;
    /** The Threads whose effects to cancel, when not only the command's (a cascade, #50). */
    readonly threadIds?: ReadonlyArray<string>;
    /** Leave running effects alone: cancel only those not yet claimed. */
    readonly pendingOnly?: boolean;
    /**
     * An attach's or an archive's cancel: it leaves the effect types that declare they outlive
     * it (`EffectHandler.outlives`), such as delivering a Reply the Thread already gave to its
     * requester (#48).
     */
    readonly spareWhatOutlives?: CancelOccasion;
    readonly reason: string;
  };
  /** What the client gets back. Stored with the receipt so a replay returns the same value. */
  readonly result?: Result;
}

/**
 * The engine's staging for one dispatch (#283). The engine inserts and projects each staged event
 * at once, in the write transaction it holds, so a later read in the same decision sees it. Only a
 * command's `decide`, and the functions that decide for it, have it. A helper deciders share, such
 * as the inbox, returns what it plans, so a decider can still discard it (`planners`).
 */
export class Staging extends Context.Service<
  Staging,
  {
    readonly stage: (
      events: ReadonlyArray<NewEvent>,
    ) => Effect.Effect<void, CommandRejected | SqlError>;
  }
>()("regent/engine/Module/Staging") {}

/**
 * Records events in the deciding command. Reads before it see the state as the command found it;
 * reads after it see these events projected.
 */
export const stage = Effect.fn("Staging.stage")(function* (events: ReadonlyArray<NewEvent>) {
  if (events.length === 0) return;
  const staging = yield* Staging;
  yield* staging.stage(events);
});

/** A helper as `planners` accepts it: one that returns an Effect may not require `Staging`. */
type StagesNothing<Helper> = Helper extends (
  ...args: infer Args
) => Effect.Effect<infer A, infer E, infer R>
  ? (...args: Args) => Effect.Effect<A, E, Exclude<R, Staging>>
  : Helper;

/**
 * Helpers that deciders call, such as the inbox: each returns what it plans and never stages, so
 * the type checker refuses one that tries.
 */
export const planners = <const Helpers extends Record<string, unknown>>(
  helpers: Helpers & { readonly [Name in keyof Helpers]: StagesNothing<Helpers[Name]> },
): Helpers => helpers;

export interface DecideContext {
  /** Epoch milliseconds from the daemon clock. */
  readonly now: number;
}

/** A command the decider refused. Recorded, so a replay is refused the same way. */
export class CommandRejected extends Schema.TaggedError<CommandRejected>()("CommandRejected", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface CommandHandler {
  /** The operation it handles, for product modules; probe modules may register without one. */
  readonly operation?: CommandOperation;
  readonly decodePayload: (payload: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  /**
   * Other Threads the command decides for, such as a subtree a stop or archive cascades through
   * (#50). The engine holds their locks too, taken in a fixed order, and asks again once it holds
   * them: if the answer grew meanwhile, it lets go and takes the larger set.
   */
  readonly lockThreads?: (command: Command) => Effect.Effect<ReadonlyArray<string>, SqlError>;
  /**
   * Reads read models, the clock, and config only. It runs inside the command's write
   * transaction, holding up every Thread's commands, so it awaits nothing but SQL and never
   * dispatches (that would deadlock on the writer). One exception reads more: an isolated
   * create plans its workspace with quick synchronous git reads (`workspaces/providers.ts`
   * `planWorkspace`), which block the event loop anyway, so its branch and base are fixed at
   * commit. `thread.rename` goes further, renaming a workspace branch with a quick `git branch -m`
   * per repo (#780), last, so the name it records is the branch's, and a refusal leaves both
   * as they were. Likewise an attach's wrapper-ready asks the harness whether the session exists
   * (`HarnessAttach.sessionExists`, one synchronous stat), so the TUI's command line is fixed at
   * commit. Its events go to `stage`, after it reads the state as the command found it, and its
   * side effects go in `effects`.
   */
  readonly decide: (
    command: Command,
    context: DecideContext,
  ) => Effect.Effect<Decision, CommandRejected | SqlError, Staging>;
}

/** A command an effect reports back with. Its id is derived from the effect id by the worker. */
export interface FollowUp {
  readonly type: string;
  readonly threadId?: string;
  readonly payload: unknown;
  /** Reports as this hook, so what the report causes keeps the hook's causation depth. */
  readonly hook?: HookPrincipal;
}

/**
 * What a watch's run returns to run again after `afterMs`, as the same outbox row: a recurring
 * check such as a pid watch. The row goes back to pending as a timer, its attempts reset. With
 * `payload`, the next run gets it instead: state the watch carries from one run to the next.
 * A run that returns `again` with no new payload found nothing; `drain` does not move the clock
 * for such a watch until a command commits (`Worker.ts`).
 */
export interface Again<P = unknown> {
  readonly _tag: "Again";
  readonly afterMs: number;
  /** A read-only check. While true, leave the pending row alone. A false answer
   * wakes its normal serialized executor, which revalidates before acting. */
  readonly stillQuiet?: (commandsCommitted: boolean) => Effect.Effect<boolean>;
  readonly payload?: P;
}

export function again(after: Duration.Input): Again<never>;
export function again<P>(after: Duration.Input, payload: P): Again<P>;
export function again<P>(after: Duration.Input, payload?: P): Again<P> {
  return {
    _tag: "Again",
    afterMs: Duration.toMillis(after),
    ...(payload === undefined ? {} : { payload }),
  };
}

export const isAgain = (value: FollowUp | Again | void): value is Again =>
  value !== undefined && "_tag" in value && value._tag === "Again";

export interface ClaimedEffect<P = unknown> {
  readonly id: string;
  readonly commandId: string;
  readonly threadId: string | undefined;
  readonly type: string;
  readonly payload: P;
  readonly attempt: number;
}

/** A cancel of a Thread's pending effects that spares what outlives it (`EffectHandler.outlives`). */
export type CancelOccasion = "attach" | "archive";

export interface EffectHandler {
  readonly decodePayload: (payload: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  /**
   * Each occasion the effect type outlives, with why: an attach or an archive of its Thread
   * cancels the Thread's pending and running effects but these. The module that owns the type
   * declares it, so no other module keeps a list of types to spare (#581, #639).
   */
  readonly outlives?: { readonly [O in CancelOccasion]?: string };
  /**
   * Process-bound effects act on a live harness process (deliver, steer, interrupt, answer an
   * approval). After a daemon crash they are cancelled, not re-run. Others are replay-safe and
   * are requeued (t3code `EffectOutbox.ts:150-172`).
   */
  readonly processBound: boolean;
  /**
   * Runs after commit. Must be idempotent or check state first. A `FollowUp` is dispatched as a
   * command; `Again` runs it again later.
   */
  readonly execute: (effect: ClaimedEffect) => Effect.Effect<FollowUp | Again | void, unknown>;
}

export interface QueryHandler {
  readonly operation?: QueryOperation;
  readonly decodeInput: (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  readonly run: (
    input: unknown,
    options: DispatchOptions,
  ) => Effect.Effect<unknown, CommandRejected | SqlError>;
}

export interface StreamHandler {
  readonly operation?: StreamOperation;
  readonly decodeInput: (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  /**
   * True for a stream that bounds its own buffer and is pulled at its reader's pace (the
   * `fleet` stream). The engine bounds every other stream, dropping with a marker.
   */
  readonly boundsItself: boolean;
  /** Runs until the client goes away. */
  readonly run: (
    input: unknown,
  ) => Effect.Effect<Stream.Stream<unknown>, CommandRejected | SqlError, Scope.Scope>;
}

export type Projector = (event: StoredEvent) => Effect.Effect<void, CommandRejected | SqlError>;
export type Reaction = (
  event: StoredEvent,
  command: Command,
) => Effect.Effect<ReadonlyArray<NewEffect>, SqlError>;

/** A projector or reaction registered against an event's definition. */
export interface Defined<Handler> {
  readonly event: EventDefinition;
  readonly handle: Handler;
}

/** A projector whose event's payload is typed by its definition. */
export const projector = <D extends EventDefinition>(
  definition: D,
  project: (event: StoredEvent<EventPayload<D>>) => Effect.Effect<void, CommandRejected | SqlError>,
): Defined<Projector> => ({ event: definition, handle: project as Projector });

/** A reaction whose event's payload is typed by its definition. */
export const reaction = <D extends EventDefinition>(
  definition: D,
  react: (
    event: StoredEvent<EventPayload<D>>,
    command: Command,
  ) => Effect.Effect<ReadonlyArray<NewEffect>, SqlError>,
): Defined<Reaction> => ({ event: definition, handle: react as Reaction });

export interface Module {
  readonly name: string;
  readonly commands?: Readonly<Record<string, CommandHandler>>;
  /**
   * Applied in the command's transaction, as each event is staged. A projector that fails with
   * `CommandRejected` rolls the whole command back and records the rejection, for invariants only
   * the database can see, such as a unique index losing a race.
   */
  readonly projectors?: ReadonlyArray<Defined<Projector>>;
  /**
   * Effects to enqueue for an event: run in the command's transaction after the decision and
   * every projector, so a module can react to another module's events durably without its
   * deciders calling it. Reads only, like a decider.
   */
  readonly reactions?: ReadonlyArray<Defined<Reaction>>;
  readonly effects?: Readonly<Record<string, EffectHandler>>;
  readonly queries?: Readonly<Record<string, QueryHandler>>;
  readonly streams?: Readonly<Record<string, StreamHandler>>;
  /**
   * Runs at daemon start, after the process-bound effects are cancelled and before the
   * replay-safe ones are requeued, the worker starts, and the socket listens, so the daemon is
   * ready only once it is done (amendment 1 of #1).
   */
  readonly recover?: Effect.Effect<void>;
  /**
   * How many Threads have work in progress that the database does not show and a daemon stop
   * would cut off, such as a harness's background tasks. A CLI restarts an older daemon only
   * when every module reports 0 (#25).
   */
  readonly busy?: Effect.Effect<number>;
  /**
   * A stop request is about to stop the daemon (#384): start no new work that a stop would cut,
   * and wait up to `within` for work already handed over to settle. Returns the Threads, as
   * `project:name`, whose work did not.
   */
  readonly quiesce?: (within: Duration.Duration) => Effect.Effect<ReadonlyArray<string>>;
}

type AnyCodec = Schema.Codec<any, any, never, never>;
const isOperation = (
  value: AnyCodec | CommandOperation | QueryOperation | StreamOperation,
): value is CommandOperation | QueryOperation | StreamOperation =>
  "kind" in value &&
  (value.kind === "command" || value.kind === "query" || value.kind === "stream");

type Decide<A, R> = (
  command: Command<A>,
  context: DecideContext,
) => Effect.Effect<Decision<R>, CommandRejected | SqlError, Staging>;
interface CommandOptions<A> {
  readonly lockThreads?: (command: Command<A>) => Effect.Effect<ReadonlyArray<string>, SqlError>;
}

/**
 * A command handler for a declared operation, whose decider returns the operation's result. A
 * bare payload Schema is for test probe modules, which have no catalogue.
 */
export function command<Op extends CommandOperation>(
  operation: Op,
  decide: Decide<Op["payload"]["Type"], ResultOf<Op>>,
  options?: CommandOptions<Op["payload"]["Type"]>,
): CommandHandler;
export function command<A>(
  payload: Schema.Codec<A, any, never, never>,
  decide: Decide<A, unknown>,
  options?: CommandOptions<A>,
): CommandHandler;
export function command(
  declared: AnyCodec | CommandOperation,
  decide: Decide<unknown, unknown>,
  options: CommandOptions<unknown> = {},
): CommandHandler {
  const operation = isOperation(declared) ? declared : undefined;
  return {
    ...(operation === undefined ? {} : { operation }),
    decodePayload: Schema.decodeUnknownEffect(operation?.payload ?? (declared as AnyCodec)),
    decide: decide as CommandHandler["decide"],
    ...(options.lockThreads === undefined
      ? {}
      : { lockThreads: options.lockThreads as NonNullable<CommandHandler["lockThreads"]> }),
  };
}

export const effect = <A>(
  payload: Schema.Codec<A, any, never, never>,
  options: {
    readonly processBound: boolean;
    readonly outlives?: EffectHandler["outlives"];
    readonly execute: (
      effect: ClaimedEffect<A>,
    ) => Effect.Effect<FollowUp | Again<A> | void, unknown>;
  },
): EffectHandler => ({
  decodePayload: Schema.decodeUnknownEffect(payload),
  processBound: options.processBound,
  ...(options.outlives === undefined ? {} : { outlives: options.outlives }),
  execute: options.execute as EffectHandler["execute"],
});

export function query<Op extends QueryOperation>(
  operation: Op,
  run: (
    input: Op["input"]["Type"],
    options: DispatchOptions,
  ) => Effect.Effect<ResultOf<Op>, CommandRejected | SqlError>,
): QueryHandler;
export function query<A>(
  input: Schema.Codec<A, any, never, never>,
  run: (input: A, options: DispatchOptions) => Effect.Effect<unknown, CommandRejected | SqlError>,
): QueryHandler;
export function query(
  declared: AnyCodec | QueryOperation,
  run: (
    input: unknown,
    options: DispatchOptions,
  ) => Effect.Effect<unknown, CommandRejected | SqlError>,
): QueryHandler {
  const operation = isOperation(declared) ? declared : undefined;
  return {
    ...(operation === undefined ? {} : { operation }),
    decodeInput: Schema.decodeUnknownEffect(operation?.input ?? (declared as AnyCodec)),
    run: run as QueryHandler["run"],
  };
}

type RunStream<A, E> = (
  input: A,
) => Effect.Effect<Stream.Stream<E>, CommandRejected | SqlError, Scope.Scope>;

export function stream<Op extends StreamOperation>(
  operation: Op,
  run: RunStream<Op["input"]["Type"], EventOf<Op>>,
  options?: { readonly boundsItself?: boolean },
): StreamHandler;
export function stream<A>(
  input: Schema.Codec<A, any, never, never>,
  run: RunStream<A, unknown>,
  options?: { readonly boundsItself?: boolean },
): StreamHandler;
export function stream(
  declared: AnyCodec | StreamOperation,
  run: RunStream<unknown, unknown>,
  options: { readonly boundsItself?: boolean } = {},
): StreamHandler {
  const operation = isOperation(declared) ? declared : undefined;
  return {
    ...(operation === undefined ? {} : { operation }),
    decodeInput: Schema.decodeUnknownEffect(operation?.input ?? (declared as AnyCodec)),
    boundsItself: options.boundsItself ?? false,
    run: run as StreamHandler["run"],
  };
}

/**
 * The engine as modules see it. Modules are built before the engine exists, so these wait for
 * it; call them from fibers and effects, not from the factory itself.
 */
export interface DispatchOptions {
  /** The hook sending or asking it, from its credential (see `../hooks/HookRuns.ts`). */
  readonly hook?: HookPrincipal;
  /** Sent from an agent's shell that cannot show which Thread it is (#771). */
  readonly unidentifiedAgent?: true;
}

export interface EngineHandle {
  readonly dispatch: (
    command: CommandEnvelope,
    options?: DispatchOptions,
  ) => Effect.Effect<DispatchResult, DispatchError>;
  readonly query: (
    name: string,
    input: unknown,
    options?: DispatchOptions,
  ) => Effect.Effect<unknown, QueryError>;
  /** Committed events, in commit order per Thread, from the moment of subscribing. */
  readonly subscribe: Effect.Effect<Stream.Stream<StoredEvent>, never, Scope.Scope>;
}

export class DaemonEngine extends Context.Service<DaemonEngine, EngineHandle>()(
  "regent/engine/Module/DaemonEngine",
) {}

/**
 * The daemon socket's path, for modules that hand it to the processes they start (hooks and
 * adapters connect back on it).
 */
export class DaemonSocketPath extends Context.Service<DaemonSocketPath, string>()(
  "regent/engine/Module/DaemonSocketPath",
) {}

/**
 * The root the daemon runs from, its checkout or install (#555): each launch loads the pi
 * extension, the Codex adapter, and the Claude channel server from it. An attach records it, so
 * `regent upgrade` keeps the build an attached TUI was launched from (#590).
 */
export class DaemonRoot extends Context.Service<DaemonRoot, string>()(
  "regent/engine/Module/DaemonRoot",
) {}

/** Built in the daemon's scope, which lasts until the daemon stops. */
export type ModuleFactory = Effect.Effect<
  Module,
  never,
  SqlClient.SqlClient | DaemonEngine | DaemonSocketPath | DaemonRoot | HookRuns | Scope.Scope
>;

/** The modules a daemon runs. Production and tests provide different lists. */
export class DaemonModules extends Context.Service<DaemonModules, ReadonlyArray<ModuleFactory>>()(
  "regent/engine/Module/DaemonModules",
) {}
