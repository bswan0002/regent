/**
 * Subscribe before the first read. As with Fleet, changes invalidate a window rather
 * than enqueueing text for a slow reader. The two pages are separate so a cold native
 * reader never delays Regent's own history or holds a database transaction open.
 */
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { HumanMessageReceived, HumanMessagesRead } from "../attention/AttentionModule.ts";
import { isEvent } from "../engine/Event.ts";
import { CommandRejected, type EngineHandle, stream } from "../engine/Module.ts";
import { WakeReset } from "../headless/wakeBudget.ts";
import { threadEnv } from "../headless/launchEnv.ts";
import type { Supervisor } from "../headless/Supervisor.ts";
import { type RoleSource, threadLaunchSettings } from "../roles/Roles.ts";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import { readThread, type ThreadRow } from "../threads/row.ts";
import { type ChatEvent, type NativeEvent, ThreadChat } from "./operations.ts";
import { recordedPage, sessionKey } from "./recorded.ts";

/** Whether the turn a prompt opened, if any, is one the Turn ledger says the user typed (#883). */
const openedByHuman = Effect.fn("Chat.openedByHuman")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  sessionRef: string,
  [from, to]: readonly [number, number],
) {
  const [turn] = yield* Effect.orDie(sql<{ readonly origin: string }>`
    SELECT origin FROM turns
    WHERE thread_id = ${threadId} AND session_ref = ${sessionRef}
      AND started_at BETWEEN ${from} AND ${to}
    ORDER BY started_at DESC LIMIT 1`);
  return turn?.origin === "human";
});

const nativePage = Effect.fn("Chat.nativePage")(function* (
  sql: SqlClient.SqlClient,
  source: RoleSource,
  thread: ThreadRow,
  session: string,
  before?: string,
) {
  const { session_ref: ref, harness, cwd } = thread;
  const empty = { type: "native", session, items: [] } as const;
  if (ref === null) return empty;
  const read = source.harnesses.get(harness)?.history;
  if (!read) return { ...empty, invalidated: true, warning: "Native history unavailable" };
  const env = threadEnv(threadLaunchSettings(source, thread).env);
  const page = yield* read({ sessionRef: ref, cwd, env }, before);
  const items = yield* Effect.forEach(page.items, ({ unkeyed, openedTurnBetween, ...item }) =>
    Effect.gen(function* () {
      const typed =
        openedTurnBetween !== undefined &&
        (yield* openedByHuman(sql, thread.thread_id, ref, openedTurnBetween));
      return {
        ...item,
        ...(typed ? { author: "human" } : {}),
        id: `native:${session}:${item.id}`,
        ...(unkeyed ? {} : { nativeId: item.id }),
      };
    }),
  );
  return {
    ...page,
    type: "native",
    session,
    items,
  } satisfies NativeEvent;
});

export const chatStream = (
  sql: SqlClient.SqlClient,
  source: RoleSource,
  engine: EngineHandle,
  supervisor: Supervisor,
) =>
  stream(
    ThreadChat,
    ({ threadId, page }) =>
      Effect.gen(function* () {
        const read = NodeSqliteClient.readOnly(
          sql.withTransaction(
            Effect.gen(function* () {
              const thread = yield* readThread(sql, threadId);
              if (!thread)
                return yield* new CommandRejected({ reason: "This Thread is unavailable." });
              const session = sessionKey(thread.harness, thread.session_ref);
              if (page && page.session !== session)
                return yield* new CommandRejected({
                  reason: "The session changed. Open Chat again.",
                });
              const recorded =
                !page || page.recorded
                  ? yield* recordedPage(sql, thread, page?.recorded)
                  : undefined;
              return { thread, session, recorded };
            }),
          ),
        );

        type Snapshot = Effect.Success<typeof read>;
        if (page) {
          const { thread, session, recorded } = yield* read;
          const ready: Stream.Stream<ChatEvent> = recorded ? Stream.make(recorded) : Stream.empty;
          return page.recorded && page.native === undefined
            ? ready
            : Stream.concat(
                ready,
                Stream.fromEffect(nativePage(sql, source, thread, session, page.native)),
              );
        }

        const changes = yield* Queue.dropping<void>(1);
        const signal = () => {
          Queue.offerUnsafe(changes, undefined);
        };
        let dirty = false;
        let activity = false;
        // One native read at a time, with just the latest request waiting.
        // A commit supersedes both an in-flight read and an unread result.
        type NativeRead = Pick<Snapshot, "thread" | "session">;
        const requests = yield* Queue.sliding<NativeRead>(1);
        let latest: NativeRead | undefined;
        let ready: NativeEvent | undefined;
        yield* Stream.fromQueue(requests).pipe(
          Stream.runForEach((request) =>
            Effect.gen(function* () {
              if (request !== latest) return;
              const result = yield* nativePage(sql, source, request.thread, request.session);
              if (request !== latest) return;
              ready = result;
              signal();
            }),
          ),
          Effect.forkScoped,
        );
        const committed = yield* engine.subscribe;
        yield* supervisor.onChatActivity(threadId, () => {
          activity = true;
          signal();
        });
        yield* committed.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              // A budget reset can release descendants. A batch Reply can commit
              // on a different responder. Neither needs a second local event.
              if (
                event.threadId === threadId ||
                (isEvent(WakeReset, event) && event.payload.threadIds.includes(threadId)) ||
                (isEvent(HumanMessageReceived, event) &&
                  event.payload.senderThreadId === threadId) ||
                (isEvent(HumanMessagesRead, event) &&
                  event.payload.senderThreadIds.includes(threadId))
              ) {
                dirty = true;
                latest = undefined;
                ready = undefined;
                signal();
              }
            }),
          ),
          Effect.forkScoped,
        );
        // Another client of a shared harness can already have undone a block.
        // Hold just the completed blocks inherited by this subscription.
        // New deltas, completions and tools don't wait for a transcript read.
        const initial = yield* read;
        const retained = new Set(
          source.harnesses.get(initial.thread.harness)?.attach?.style === "shared"
            ? supervisor
                .chatActivity(threadId)
                ?.items.filter(
                  (row) => row.kind === "assistant" && row.nativeId && row.status !== "streaming",
                )
                .map((row) => row.id)
            : undefined,
        );
        const activityWindow = () => {
          const turn = supervisor.chatActivity(threadId);
          if (!turn || !retained.size) return turn;
          return {
            ...turn,
            items: turn.items.map((row) =>
              retained.has(row.id) && row.kind === "assistant"
                ? { ...row, requiresNative: true }
                : row,
            ),
          };
        };
        const snapshot = (current: Snapshot): Stream.Stream<ChatEvent> => {
          const { session, recorded } = current;
          if (!dirty) {
            latest = { thread: current.thread, session };
            Queue.offerUnsafe(requests, latest);
          }
          activity = false;
          const turn = activityWindow();
          return Stream.fromIterable<ChatEvent>([
            recorded!,
            turn?.session === session
              ? turn
              : { type: "live", session, items: [], clipped: false, driven: false },
          ]);
        };

        const first = snapshot(initial);
        const later = Stream.fromQueue(changes).pipe(
          Stream.flatMap((): Stream.Stream<ChatEvent> => {
            if (dirty) {
              dirty = false;
              return Stream.unwrap(read.pipe(Effect.map(snapshot), Effect.orDie));
            }
            const events: ChatEvent[] = [];
            if (activity) {
              activity = false;
              const turn = activityWindow();
              if (turn && turn.session === latest?.session) events.push(turn);
            }
            if (ready) {
              events.push(ready);
              ready = undefined;
            }
            return Stream.fromIterable(events);
          }),
        );
        return Stream.concat(first, later);
      }),
    { boundsItself: true },
  );
