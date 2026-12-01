/**
 * The engine: `dispatch(command) → result`.
 *
 * Follows t3code `apps/server/src/orchestration-v2/EventSink.ts` `commitCommand` and
 * `Orchestrator.ts` receipt handling (commit 73c1866). Per Thread, one command at a time:
 * decide with no side effects, then one transaction reserves the receipt, appends events,
 * applies projectors, enqueues effects, and cancels unsettled effects. Cancellation signals
 * and worker wake-ups go out only after commit.
 *
 * Deviations from t3code:
 * - t3code rebuilds a replay's answer from the command's stored events. regent stores the
 *   decider's result on the receipt, which is the same durable fact with less code.
 * - t3code detects a reused command id only when the Thread differs. regent also stores a
 *   hash of the command's type, Thread, and payload, and rejects a reuse whose hash differs
 *   (amendment 14 of #1).
 * - A command that cancels its Thread's unsettled effects spares the effects it enqueues
 *   itself, so one decision can both supersede old work and start new work.
 * - Another module may amend an accepted decision (`Module.amends`), adding events, effects, and
 *   result fields in the same transaction. t3code's single orchestrator decides everything in
 *   one place; regent's modules own separate read models, and archiving a Thread must also fail
 *   its Inbox and stop its process in that one transaction (amendment 2 of #1).
 * - A projector may fail with `CommandRejected`. The transaction rolls back and the rejection
 *   is recorded like a decider's, so a unique index losing a race between two Threads' locks
 *   (Thread names, ticket #3) is a refusal, not an internal error. t3code's projectors cannot
 *   refuse a command.
 */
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
  type Amender,
  type Command,
  type CommandHandler,
  CommandRejected,
  type EffectHandler,
  type Module,
  type QueryHandler,
  type StoredEvent,
  type StreamHandler,
} from "./Module.ts";
import type { CommandEnvelope } from "../protocol.ts";
import * as Outbox from "./Outbox.ts";

/** @public Part of `DispatchError`, so callers can name it. */
export class UnknownCommand extends Schema.TaggedError<UnknownCommand>()("UnknownCommand", {
  commandType: Schema.String,
}) {
  override get message(): string {
    return `This Daemon has no command named ${this.commandType}.`;
  }
}

/** @public Part of the query error union, so callers can name it. */
export class UnknownQuery extends Schema.TaggedError<UnknownQuery>()("UnknownQuery", {
  name: Schema.String,
}) {
  override get message(): string {
    return `This Daemon has no query named ${this.name}.`;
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

export interface Engine {
  readonly dispatch: (command: CommandEnvelope) => Effect.Effect<DispatchResult, DispatchError>;
  readonly query: (
    name: string,
    input: unknown,
  ) => Effect.Effect<unknown, UnknownQuery | InvalidPayload | CommandRejected | SqlError>;
  /** Scoped: the stream's subscriptions last until the scope closes. */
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
  readonly effectHandler: (effectType: string) => EffectHandler | undefined;
  readonly processBoundEffectTypes: ReadonlyArray<string>;
  readonly outbox: Outbox.Outbox;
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
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );

const payloadHash = (command: CommandEnvelope) =>
  NodeCrypto.createHash("sha256")
    .update(
      canonicalJson({
        type: command.type,
        threadId: command.threadId ?? null,
        payload: command.payload ?? null,
      }),
    )
    .digest("hex");

/** Global commands serialize on their own key. */
const DAEMON_LOCK_KEY = "\u0000daemon";

const collect = <H>(
  modules: ReadonlyArray<Module>,
  pick: (module: Module) => Readonly<Record<string, H>> | undefined,
) => {
  const merged = new Map<string, H>();
  for (const module of modules) {
    for (const [name, handler] of Object.entries(pick(module) ?? {})) {
      if (merged.has(name)) throw new Error(`Two engine modules register ${name}.`);
      merged.set(name, handler);
    }
  }
  return merged;
};

export const make = (
  sql: SqlClient.SqlClient,
  modules: ReadonlyArray<Module>,
): Effect.Effect<Engine> =>
  Effect.gen(function* () {
    const commands = collect<CommandHandler>(modules, (module) => module.commands);
    const effects = collect<EffectHandler>(modules, (module) => module.effects);
    const queries = collect<QueryHandler>(modules, (module) => module.queries);
    const streams = collect<StreamHandler>(modules, (module) => module.streams);
    const amenders = new Map<string, Array<Amender>>();
    for (const module of modules) {
      for (const [commandType, amend] of Object.entries(module.amends ?? {})) {
        amenders.set(commandType, [...(amenders.get(commandType) ?? []), amend]);
      }
    }
    const committed = yield* PubSub.unbounded<StoredEvent>();
    const projectors = new Map<
      string,
      Array<(event: StoredEvent) => Effect.Effect<void, CommandRejected | SqlError>>
    >();
    for (const module of modules) {
      for (const [eventType, projector] of Object.entries(module.projectors ?? {})) {
        projectors.set(eventType, [...(projectors.get(eventType) ?? []), projector]);
      }
    }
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

    const dispatchLocked = (envelope: CommandEnvelope, handler: CommandHandler) =>
      Effect.gen(function* () {
        const hash = payloadHash(envelope);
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
        };
        const now = yield* Clock.currentTimeMillis;
        const reject = (error: CommandRejected) =>
          Effect.gen(function* () {
            yield* recordRejection(envelope, hash, error, now);
            // A concurrent dispatch of the same id on another lock key may have won the insert.
            const stored = yield* readReceipt(envelope.commandId);
            if (stored === undefined) return yield* Effect.fail(error);
            return yield* replay(envelope, hash, stored);
          });
        const decided = yield* Effect.result(
          Effect.gen(function* () {
            let decision = yield* handler.decide(command, { now });
            for (const amend of amenders.get(envelope.type) ?? []) {
              decision = yield* amend(command, { now }, decision);
            }
            return decision;
          }),
        );
        if (decided._tag === "Failure") {
          const error = decided.failure;
          if (error._tag !== "CommandRejected") return yield* Effect.fail(error);
          return yield* reject(error);
        }
        const decision = decided.success;

        const transaction = yield* Effect.result(
          sql.withTransaction(
            Effect.gen(function* () {
              const reserved = yield* sql`
              INSERT INTO command_receipts (
                command_id, thread_id, command_type, payload_hash, status, result_json, accepted_at
              ) VALUES (
                ${envelope.commandId}, ${envelope.threadId ?? null}, ${envelope.type}, ${hash},
                'accepted', ${JSON.stringify(decision.result ?? null)}, ${now}
              )
              ON CONFLICT (command_id) DO NOTHING
              RETURNING command_id
            `;
              if (reserved.length === 0)
                return {
                  reserved: false as const,
                  cancelled: [] as ReadonlyArray<string>,
                  events: [] as ReadonlyArray<StoredEvent>,
                };
              const storedEvents: Array<StoredEvent> = [];

              let lastSequence: number | undefined;
              for (const event of decision.events ?? []) {
                const rows = yield* sql<{ readonly sequence: number }>`
                INSERT INTO events (command_id, thread_id, event_type, payload_json, occurred_at)
                VALUES (${envelope.commandId}, ${envelope.threadId ?? null}, ${event.type},
                        ${JSON.stringify(event.payload ?? null)}, ${now})
                RETURNING sequence
              `;
                const sequence = rows[0]!.sequence;
                lastSequence = sequence;
                const stored: StoredEvent = {
                  ...event,
                  sequence,
                  commandId: envelope.commandId,
                  threadId: envelope.threadId,
                  occurredAt: now,
                };
                storedEvents.push(stored);
                for (const project of projectors.get(event.type) ?? []) yield* project(stored);
              }
              yield* outbox.enqueue({
                commandId: envelope.commandId,
                threadId: envelope.threadId,
                effects: decision.effects ?? [],
                now,
              });
              if (lastSequence !== undefined) {
                yield* sql`UPDATE command_receipts SET sequence = ${lastSequence} WHERE command_id = ${envelope.commandId}`;
              }
              const cancelled =
                decision.cancelUnsettledEffects === undefined
                  ? []
                  : yield* outbox.cancelUnsettled({
                      commandId: envelope.commandId,
                      threadId: envelope.threadId,
                      effectTypes: decision.cancelUnsettledEffects.effectTypes,
                      reason: decision.cancelUnsettledEffects.reason,
                      now,
                    });
              return { reserved: true as const, cancelled, events: storedEvents };
            }),
          ),
        );
        if (transaction._tag === "Failure") {
          const error = transaction.failure;
          if (error._tag !== "CommandRejected") return yield* Effect.fail(error);
          return yield* reject(error);
        }
        const transacted = transaction.success;

        if (!transacted.reserved) {
          const stored = yield* readReceipt(envelope.commandId);
          return yield* replay(envelope, hash, stored!);
        }
        yield* outbox.signalCancellations(transacted.cancelled);
        // Still under the Thread's lock, so subscribers see each Thread's events in commit order.
        yield* PubSub.publishAll(committed, transacted.events);
        if ((decision.effects ?? []).length > 0) yield* outbox.notifyAvailable;
        return { result: decision.result ?? null, replayed: false };
      });

    return {
      dispatch: (envelope) =>
        Effect.suspend((): Effect.Effect<DispatchResult, DispatchError> => {
          const handler = commands.get(envelope.type);
          if (handler === undefined)
            return Effect.fail(new UnknownCommand({ commandType: envelope.type }));
          return lock.withLock(
            envelope.threadId ?? DAEMON_LOCK_KEY,
            dispatchLocked(envelope, handler),
          );
        }),
      query: (name, input) =>
        Effect.suspend(
          (): Effect.Effect<
            unknown,
            UnknownQuery | InvalidPayload | CommandRejected | SqlError
          > => {
            const handler = queries.get(name);
            if (handler === undefined) return Effect.fail(new UnknownQuery({ name }));
            return handler.decodeInput(input).pipe(
              Effect.mapError(
                (error) => new InvalidPayload({ target: name, issue: error.message }),
              ),
              // Queries only read, so they run on the reader worker.
              Effect.flatMap((input) => NodeSqliteClient.readOnly(handler.run(input))),
            );
          },
        ),
      stream: (name, input) =>
        Effect.suspend(
          (): Effect.Effect<
            Stream.Stream<unknown>,
            UnknownQuery | InvalidPayload | CommandRejected | SqlError,
            Scope.Scope
          > => {
            const handler = streams.get(name);
            if (handler === undefined) return Effect.fail(new UnknownQuery({ name }));
            return handler.decodeInput(input).pipe(
              Effect.mapError(
                (error) => new InvalidPayload({ target: name, issue: error.message }),
              ),
              Effect.flatMap(handler.run),
            );
          },
        ),
      subscribe: PubSub.subscribe(committed).pipe(Effect.map(Stream.fromSubscription)),
      effectHandler: (effectType) => effects.get(effectType),
      processBoundEffectTypes: [...effects]
        .filter(([, handler]) => handler.processBound)
        .map(([type]) => type),
      outbox,
    } satisfies Engine;
  });
