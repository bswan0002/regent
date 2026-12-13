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
import { threadEnv } from "../headless/launchEnv.ts";
import type { Supervisor } from "../headless/Supervisor.ts";
import { type RoleSource, threadLaunchSettings } from "../roles/Roles.ts";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import { readThread, type ThreadRow } from "../threads/row.ts";
import { type ChatEvent, type NativeEvent, ThreadChat } from "./operations.ts";
import { recordedPage, sessionKey } from "./recorded.ts";

const nativePage = Effect.fn("Chat.nativePage")(function* (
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
  return {
    ...page,
    type: "native",
    session,
    items: page.items.map(({ unkeyed, ...item }) => ({
      ...item,
      id: `native:${session}:${item.id}`,
      ...(unkeyed ? {} : { nativeId: item.id }),
    })),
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

        const pages = ({ thread, session, recorded }: Effect.Success<typeof read>) => {
          const events: ChatEvent[] = recorded ? [recorded] : [];
          if (!page) {
            const activity = supervisor.chatActivity(threadId);
            events.push(
              activity?.session === session
                ? activity
                : { type: "live", session, items: [], clipped: false, driven: false },
            );
          }
          const ready = Stream.fromIterable(events);
          return page?.recorded && page.native === undefined
            ? ready
            : Stream.concat(
                ready,
                Stream.fromEffect(nativePage(source, thread, session, page?.native)),
              );
        };
        if (page) return pages(yield* read);

        const changes = yield* Queue.dropping<void>(1);
        const signal = () => {
          Queue.offerUnsafe(changes, undefined);
        };
        let dirty = false;
        const committed = yield* engine.subscribe;
        yield* supervisor.onChatActivity(threadId, signal);
        yield* committed.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              // A batch Reply belongs to the first responder but can commit on another.
              if (
                event.threadId === threadId ||
                (isEvent(HumanMessageReceived, event) &&
                  event.payload.senderThreadId === threadId) ||
                (isEvent(HumanMessagesRead, event) &&
                  event.payload.senderThreadIds.includes(threadId))
              ) {
                dirty = true;
                signal();
              }
            }),
          ),
          Effect.forkScoped,
        );
        const first = pages(yield* read);
        const later = Stream.fromQueue(changes).pipe(
          Stream.flatMap((): Stream.Stream<ChatEvent> => {
            if (!dirty) {
              const activity = supervisor.chatActivity(threadId);
              return activity ? Stream.make(activity) : Stream.empty;
            }
            dirty = false;
            return Stream.unwrap(read.pipe(Effect.map(pages), Effect.orDie));
          }),
        );
        return Stream.concat(first, later);
      }),
    { boundsItself: true },
  );
