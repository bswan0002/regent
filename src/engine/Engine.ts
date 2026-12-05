/**
 * The engine: `dispatch(command) → result`.
 *
 * Follows t3code `apps/server/src/orchestration-v2/EventSink.ts` `commitCommand` and
 * `Orchestrator.ts` receipt handling (commit 73c1866). Per Thread, one command at a time,
 * one transaction reserves the receipt, decides with no side effects while appending and
 * projecting the events the decider stages, enqueues effects, and cancels pending effects.
 * Cancellation signals and worker wake-ups go out only after commit.
 *
 * Deviations from t3code:
 * - t3code's decider emits events into a list and folds them over its projection in memory
 *   (`Orchestrator.ts` `getProjectionWithPendingEvents`), so a later read sees them. regent's
 *   projections are SQL tables its deciders already read, so `stage` inserts and projects each
 *   event at once, inside the write transaction, and a rejection rolls them back (#283). A read's
 *   meaning then depends on whether it comes before or after a stage.
 * - t3code plans a command before its transaction and rechecks inside it the few facts a plan
 *   can lose meanwhile (a fork's source Thread). regent decides inside the write transaction,
 *   so a decision that reads other Threads (a parent chain, a live-children count, a batch's
 *   endings) sees one snapshot that no other Thread's command can change before it commits
 *   (#199). Every other command waits for a decider, so it awaits nothing but SQL.
 * - t3code rebuilds a replay's answer from the command's stored events. regent stores the
 *   decider's result on the receipt, which is the same durable fact with less code.
 * - t3code detects a reused command id only when the Thread differs. regent also stores a
 *   hash of the command's type, Thread, and payload, and rejects a reuse whose hash differs
 *   (amendment 14 of #1).
 * - A command that cancels its Thread's pending effects spares the effects it enqueues
 *   itself, so one decision can both supersede old work and start new work.
 * - A projector may fail with `CommandRejected`. The transaction rolls back and the rejection
 *   is recorded like a decider's, so a unique index losing a race between two Threads' locks
 *   (Thread names, ticket #3) is a refusal, not an internal error. t3code's projectors cannot
 *   refuse a command.
 * - A command may decide for other Threads too (`lockThreads`; the stop and archive cascades,
 *   #50): it holds every one of their locks, taken in sorted order, and its events, effects, and
 *   effect cancellations may each name their Thread. t3code's `cancelDelegatedTask` nests two
 *   threads' locks and dispatches one command per thread; regent commits a cascade in one
 *   transaction.
 * - A module may react to any module's events (`reactions`): effects it enqueues in the same
 *   transaction, after the projectors, so its work survives a crash (the hooks of ADR-0015).
 *   t3code's reactors (`PullRequestSyncReactor.ts`) subscribe to `streamDomainEvents` after
 *   commit, so an event a reactor had not reached when the server died is never acted on.
 * - A command may carry the hook that sent it (ADR-0015), so deciders know their principal and
 *   causation depth; an operation can forbid hooks (`hookForbidden`).
 */
// @effect-diagnostics nodeBuiltinImport:off -- payloadHash is a synchronous SHA-256; Effect's Digest is an async service.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import * as KeyedLock from "./KeyedLock.ts";
import {
  type Command,
  type CommandHandler,
  CommandRejected,
  type Defined,
  type DispatchOptions,
  type EffectHandler,
  type Ending,
  type HookPrincipal,
  type NewEffect,
  type NewEvent,
  type Module,
  type Projector,
  type QueryHandler,
  type Reaction,
  Staging,
  type StoredEvent,
  type StreamHandler,
} from "./Module.ts";
import type { CommandEnvelope } from "../protocol.ts";
import * as Outbox from "./Outbox.ts";
import { bounded } from "./boundedFeed.ts";

/** Events a stream's reader may fall behind by before newer ones are dropped with a marker. */
const STREAM_BUFFER = 1_000;

/** @public Part of `DispatchError`, so callers can name it. */
export class UnknownCommand extends Schema.TaggedError<UnknownCommand>()("UnknownCommand", {
  commandType: Schema.String,
}) {
  override get message(): string {
    return `This daemon has no command named ${this.commandType}.`;
  }
}

/** @public Part of the query error union, so callers can name it. */
export class UnknownQuery extends Schema.TaggedError<UnknownQuery>()("UnknownQuery", {
  queryName: Schema.String,
}) {
  override get message(): string {
    return `This daemon has no query named ${this.queryName}.`;
  }
}

/** @public Part of `DispatchError` and the query error union, so callers can name it. */
export class InvalidPayload extends Schema.TaggedError<InvalidPayload>()("InvalidPayload", {
  target: Schema.String,
  issue: Schema.String,
}) {
  override get message(): string {
    return `Invalid input for ${this.target}: ${this.issue}`;
  }
}

/**
 * A command id reused for a different command, Thread, or payload.
 * @public Part of `DispatchError`, so callers can name it.
 */
export class CommandIdConflict extends Schema.TaggedError<CommandIdConflict>()(
  "CommandIdConflict",
  {
    commandId: Schema.String,
  },
) {
  override get message(): string {
    return `Command id ${this.commandId} was already used for a different command. Use a new id for a new command, and the same id only to retry the same one.`;
  }
}

export interface DispatchResult {
  readonly result: unknown;
  /** True when this command id was already committed and the stored result was returned. */
  readonly replayed: boolean;
}

export type DispatchError =
  | UnknownCommand
  | InvalidPayload
  | CommandRejected
  | CommandIdConflict
  | SqlError;

export type QueryError = UnknownQuery | InvalidPayload | CommandRejected | SqlError;

export interface Engine {
  readonly dispatch: (
    command: CommandEnvelope,
    options?: DispatchOptions,
  ) => Effect.Effect<DispatchResult, DispatchError>;
  readonly query: (
    name: string,
    input: unknown,
    options?: DispatchOptions,
  ) => Effect.Effect<unknown, QueryError>;
  /**
   * Scoped: the stream's subscriptions last until the scope closes. Bounded: a reader that falls
   * behind loses events, with a marker in their place.
   */
  readonly stream: (
    name: string,
    input: unknown,
  ) => Effect.Effect<
    Stream.Stream<unknown>,
    UnknownQuery | InvalidPayload | CommandRejected | SqlError,
    Scope.Scope
  >;
  /**
   * Committed events from the moment of subscribing, published after commit and in commit order
   * per Thread (t3code `EventSink.ts:328-355`, commit then publish).
   */
  readonly subscribe: Effect.Effect<Stream.Stream<StoredEvent>, never, Scope.Scope>;
  /** Whether only the user may send this command (`Operation.ts` `humanOnly`). */
  readonly humanOnly: (commandType: string) => boolean;
  readonly effectHandler: (effectType: string) => EffectHandler | undefined;
  readonly processBoundEffectTypes: ReadonlyArray<string>;
  readonly outbox: Outbox.Outbox;
  /** How many commands have committed: `drain` tells from it whether a watch may find more. */
  readonly commits: () => number;
}

interface ReceiptRow {
  readonly command_type: string;
  readonly thread_id: string | null;
  readonly payload_hash: string;
  readonly status: "accepted" | "rejected";
  readonly result_json: string | null;
  readonly error_message: string | null;
}

/** JSON with object keys sorted, so equal payloads hash equally whatever their key order. */
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );

/** A hook's command hashes with its name, so a hook never replays the user's command as its own. */
const payloadHash = (command: CommandEnvelope, hook: HookPrincipal | undefined) =>
  NodeCrypto.createHash("sha256")
    .update(
      canonicalJson({
        type: command.type,
        threadId: command.threadId ?? null,
        payload: command.payload ?? null,
        ...(hook === undefined ? {} : { hook: hook.name }),
      }),
    )
    .digest("hex");

/** Global commands serialize on their own key. */
const DAEMON_LOCK_KEY = "\u0000daemon";

const collect = <H extends { readonly operation?: { readonly name: string } } | EffectHandler>(
  modules: ReadonlyArray<Module>,
  pick: (module: Module) => Readonly<Record<string, H>> | undefined,
) => {
  const merged = new Map<string, H>();
  for (const module of modules) {
    for (const [name, handler] of Object.entries(pick(module) ?? {})) {
      if (merged.has(name)) throw new Error(`Two engine modules register ${name}.`);
      const operation = "operation" in handler ? handler.operation : undefined;
      if (operation !== undefined && operation.name !== name) {
        throw new Error(`${module.name} registers ${operation.name}'s handler as ${name}.`);
      }
      merged.set(name, handler);
    }
  }
  return merged;
};

/** Every module's handlers for each event type, in module order. */
const byEvent = <Handler>(
  modules: ReadonlyArray<Module>,
  pick: (module: Module) => ReadonlyArray<Defined<Handler>> | undefined,
) => {
  const merged = new Map<string, Array<Handler>>();
  for (const module of modules) {
    for (const registered of pick(module) ?? []) {
      const eventType = registered.event.name;
      merged.set(eventType, [...(merged.get(eventType) ?? []), registered.handle]);
    }
  }
  return merged;
};

/** The effect types that outlive each ending, as their handlers declare (`EffectHandler.outlives`). */
export const outlivingTypes = (
  effects: ReadonlyMap<string, EffectHandler>,
): { readonly [E in Ending]: ReadonlyArray<string> } => {
  const declaring = (ending: Ending) =>
    [...effects]
      .filter(([, handler]) => handler.outlives?.[ending] !== undefined)
      .map(([type]) => type);
  return { attach: declaring("attach"), archive: declaring("archive") };
};

export const make: (
  sql: SqlClient.SqlClient,
  modules: ReadonlyArray<Module>,
  options?: { readonly streamBuffer?: number },
) => Effect.Effect<Engine> = Effect.fn("Engine.make")(function* (sql, modules, options = {}) {
  const streamBuffer = options.streamBuffer ?? STREAM_BUFFER;
  const commands = collect<CommandHandler>(modules, (module) => module.commands);
  const effects = collect<EffectHandler>(modules, (module) => module.effects);
  const outliving = outlivingTypes(effects);
  const queries = collect<QueryHandler>(modules, (module) => module.queries);
  const streams = collect<StreamHandler>(modules, (module) => module.streams);
  const committed = yield* PubSub.unbounded<StoredEvent>();
  let commits = 0;
  const projectors = byEvent<Projector>(modules, (module) => module.projectors);
  const reactions = byEvent<Reaction>(modules, (module) => module.reactions);
  const lock = yield* KeyedLock.make<string>();
  const outbox = yield* Outbox.make(sql);

  const readReceipt = (commandId: string) =>
    sql<ReceiptRow>`
        SELECT command_type, thread_id, payload_hash, status, result_json, error_message
        FROM command_receipts WHERE command_id = ${commandId}
      `.pipe(Effect.map((rows) => rows[0]));

  const replay = (command: CommandEnvelope, hash: string, receipt: ReceiptRow) =>
    receipt.payload_hash !== hash
      ? Effect.fail(new CommandIdConflict({ commandId: command.commandId }))
      : receipt.status === "rejected"
        ? Effect.fail(new CommandRejected({ reason: receipt.error_message ?? "Rejected." }))
        : Effect.succeed({
            result: receipt.result_json === null ? null : JSON.parse(receipt.result_json),
            replayed: true,
          });

  const recordRejection = (
    command: CommandEnvelope,
    hash: string,
    rejection: CommandRejected,
    now: number,
  ) =>
    sql`
        INSERT INTO command_receipts (
          command_id, thread_id, command_type, payload_hash, status, error_code, error_message, accepted_at
        ) VALUES (
          ${command.commandId}, ${command.threadId ?? null}, ${command.type}, ${hash},
          'rejected', 'rejected', ${rejection.reason}, ${now}
        )
        ON CONFLICT (command_id) DO NOTHING
      `;

  const dispatchLocked = Effect.fn("Engine.dispatchLocked")(function* (
    envelope: CommandEnvelope,
    handler: CommandHandler,
    hook: HookPrincipal | undefined,
  ) {
    const hash = payloadHash(envelope, hook);
    const existing = yield* readReceipt(envelope.commandId);
    if (existing !== undefined) return yield* replay(envelope, hash, existing);

    const payload = yield* handler
      .decodePayload(envelope.payload)
      .pipe(
        Effect.mapError(
          (error) => new InvalidPayload({ target: envelope.type, issue: error.message }),
        ),
      );
    const command: Command = {
      commandId: envelope.commandId,
      type: envelope.type,
      threadId: envelope.threadId,
      payload,
      ...(hook === undefined ? {} : { hook }),
    };
    const now = yield* Clock.currentTimeMillis;
    const reject = Effect.fn("Engine.reject")(function* (error: CommandRejected) {
      yield* recordRejection(envelope, hash, error, now);
      // A concurrent dispatch of the same id on another lock key may have won the insert.
      const stored = yield* readReceipt(envelope.commandId);
      if (stored === undefined) return yield* error;
      return yield* replay(envelope, hash, stored);
    });
    const transaction = yield* Effect.result(
      sql.withTransaction(
        Effect.gen(function* () {
          // Reserved before the decision, so a command id another dispatch already committed
          // stages nothing. The result is filled in once the decision returns.
          const reserved = yield* sql`
              INSERT INTO command_receipts (
                command_id, thread_id, command_type, payload_hash, status, result_json, accepted_at
              ) VALUES (
                ${envelope.commandId}, ${envelope.threadId ?? null}, ${envelope.type}, ${hash},
                'accepted', NULL, ${now}
              )
              ON CONFLICT (command_id) DO NOTHING
              RETURNING command_id
            `;
          if (reserved.length === 0)
            return {
              reserved: false as const,
              result: null,
              cancelled: [] as ReadonlyArray<string>,
              events: [] as ReadonlyArray<StoredEvent>,
              enqueued: 0,
            };
          const storedEvents: Array<StoredEvent> = [];
          const reacted: Array<NewEffect> = [];

          const insertAndProject = Effect.fn("Engine.insertAndProject")(function* (
            events: ReadonlyArray<NewEvent>,
          ) {
            for (const event of events) {
              const payloadJson = yield* encodeJson(event.payload ?? null).pipe(Effect.orDie);
              const rows = yield* sql<{ readonly sequence: number }>`
                  INSERT INTO events (command_id, thread_id, event_type, payload_json, occurred_at)
                  VALUES (${envelope.commandId}, ${event.threadId ?? envelope.threadId ?? null}, ${event.type},
                          ${payloadJson}, ${now})
                  RETURNING sequence
                `;
              const stored: StoredEvent = {
                ...event,
                sequence: rows[0]!.sequence,
                commandId: envelope.commandId,
                threadId: event.threadId ?? envelope.threadId,
                occurredAt: now,
              };
              storedEvents.push(stored);
              for (const project of projectors.get(event.type) ?? []) yield* project(stored);
            }
          });
          const decision = yield* handler
            .decide(command, { now })
            .pipe(Effect.provideService(Staging, { stage: insertAndProject }));
          const result = decision.result ?? null;
          const resultJson = yield* encodeJson(result).pipe(Effect.orDie);
          const lastSequence = storedEvents.at(-1)?.sequence ?? null;
          yield* sql`
              UPDATE command_receipts SET result_json = ${resultJson}, sequence = ${lastSequence}
              WHERE command_id = ${envelope.commandId}
            `;
          // After every projector, so a reaction reads the whole command's state.
          for (const stored of storedEvents) {
            for (const react of reactions.get(stored.type) ?? []) {
              reacted.push(...(yield* react(stored, command)));
            }
          }
          yield* outbox.enqueue({
            commandId: envelope.commandId,
            threadId: envelope.threadId,
            effects: [...(decision.effects ?? []), ...reacted],
            now,
          });
          const cancelled =
            decision.cancelPendingEffects === undefined
              ? []
              : yield* outbox.cancelPending({
                  commandId: envelope.commandId,
                  threadId: envelope.threadId,
                  effectTypes: decision.cancelPendingEffects.effectTypes,
                  spareEffectTypes:
                    decision.cancelPendingEffects.spareWhatOutlives === undefined
                      ? undefined
                      : outliving[decision.cancelPendingEffects.spareWhatOutlives],
                  threadIds: decision.cancelPendingEffects.threadIds,
                  pendingOnly: decision.cancelPendingEffects.pendingOnly,
                  reason: decision.cancelPendingEffects.reason,
                  now,
                });
          return {
            reserved: true as const,
            result,
            cancelled,
            events: storedEvents,
            enqueued: (decision.effects ?? []).length + reacted.length,
          };
        }),
      ),
    );
    if (transaction._tag === "Failure") {
      const error = transaction.failure;
      if (error._tag !== "CommandRejected") return yield* error;
      return yield* reject(error);
    }
    const transacted = transaction.success;

    if (!transacted.reserved) {
      const stored = yield* readReceipt(envelope.commandId);
      return yield* replay(envelope, hash, stored!);
    }
    commits += 1;
    yield* outbox.signalCancellations(transacted.cancelled);
    // Still under the Thread's lock, so subscribers see each Thread's events in commit order.
    yield* PubSub.publishAll(committed, transacted.events);
    if (transacted.enqueued > 0) yield* outbox.notifyAvailable;
    return { result: transacted.result, replayed: false };
  });

  /** Holds every key's lock, taken in sorted order so two cascades never wait on each other. */
  const withLocks = <A, E>(keys: ReadonlyArray<string>, effect: Effect.Effect<A, E>) =>
    [...keys]
      .sort()
      .reduceRight<Effect.Effect<A, E>>((inner, key) => lock.withLock(key, inner), effect);

  /**
   * A command that decides for other Threads too (#50): lock them all, then check the set did not
   * grow while waiting (a delegate under a child's lock adds a grandchild). If it did, let go and
   * lock the larger set. A command already committed replays without asking.
   */
  const dispatchCascade = Effect.fn("Engine.dispatchCascade")(function* (
    envelope: CommandEnvelope,
    handler: CommandHandler,
    primary: string,
    lockThreads: NonNullable<CommandHandler["lockThreads"]>,
    hook: HookPrincipal | undefined,
  ) {
    const payload = yield* handler
      .decodePayload(envelope.payload)
      .pipe(
        Effect.mapError(
          (error) => new InvalidPayload({ target: envelope.type, issue: error.message }),
        ),
      );
    const command: Command = {
      commandId: envelope.commandId,
      type: envelope.type,
      threadId: envelope.threadId,
      payload,
    };
    let keys = new Set([primary, ...(yield* lockThreads(command))]);
    while (true) {
      const held = keys;
      const attempt = yield* withLocks(
        [...held],
        Effect.gen(function* () {
          const wanted = new Set([primary, ...(yield* lockThreads(command))]);
          if ([...wanted].some((key) => !held.has(key))) {
            return { done: false as const, keys: new Set([...held, ...wanted]) };
          }
          return { done: true as const, result: yield* dispatchLocked(envelope, handler, hook) };
        }),
      );
      if (attempt.done) return attempt.result;
      keys = attempt.keys;
    }
  });

  return {
    dispatch: (envelope, options = {}) =>
      Effect.suspend((): Effect.Effect<DispatchResult, DispatchError> => {
        const handler = commands.get(envelope.type);
        if (handler === undefined)
          return Effect.fail(new UnknownCommand({ commandType: envelope.type }));
        const { hook } = options;
        if (hook !== undefined && handler.operation?.hookForbidden === true) {
          return Effect.fail(
            new CommandRejected({
              reason: `Hook "${hook.name}" cannot send ${envelope.type}: only the human can.`,
            }),
          );
        }
        const primary = envelope.threadId ?? DAEMON_LOCK_KEY;
        const lockThreads = handler.lockThreads;
        if (lockThreads === undefined) {
          return lock.withLock(primary, dispatchLocked(envelope, handler, hook));
        }
        return dispatchCascade(envelope, handler, primary, lockThreads, hook);
      }),
    query: (name, input, options = {}) =>
      Effect.suspend((): Effect.Effect<unknown, QueryError> => {
        const handler = queries.get(name);
        if (handler === undefined) return Effect.fail(new UnknownQuery({ queryName: name }));
        return handler.decodeInput(input).pipe(
          Effect.mapError((error) => new InvalidPayload({ target: name, issue: error.message })),
          // Queries only read, so they run on the reader worker, in one transaction: a query of
          // several statements sees one snapshot, never half of a command's commit (#193). As
          // t3code's `ThreadFind` reads (commit 73c1866).
          Effect.flatMap((input) =>
            NodeSqliteClient.readOnly(sql.withTransaction(handler.run(input, options))),
          ),
        );
      }),
    stream: (name, input) =>
      Effect.suspend(
        (): Effect.Effect<
          Stream.Stream<unknown>,
          UnknownQuery | InvalidPayload | CommandRejected | SqlError,
          Scope.Scope
        > => {
          const handler = streams.get(name);
          if (handler === undefined) return Effect.fail(new UnknownQuery({ queryName: name }));
          return handler.decodeInput(input).pipe(
            Effect.mapError((error) => new InvalidPayload({ target: name, issue: error.message })),
            Effect.flatMap((decoded) =>
              handler.boundsItself
                ? handler.run(decoded)
                : Effect.flatMap(handler.run(decoded), (source) => bounded(source, streamBuffer)),
            ),
          );
        },
      ),
    subscribe: PubSub.subscribe(committed).pipe(Effect.map(Stream.fromSubscription)),
    humanOnly: (commandType) => commands.get(commandType)?.operation?.humanOnly ?? false,
    effectHandler: (effectType) => effects.get(effectType),
    processBoundEffectTypes: [...effects]
      .filter(([, handler]) => handler.processBound)
      .map(([type]) => type),
    outbox,
    commits: () => commits,
  } satisfies Engine;
});
