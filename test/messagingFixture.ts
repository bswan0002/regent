/**
 * Messaging scenario: two Projects (alpha and beta) of pi Threads, with every Harness on one fake
 * Driver so Threads of different Harnesses exchange Messages. For the messaging, channel server,
 * and pi extension tests.
 */
import * as Effect from "effect/Effect";
import { makeWorld } from "./world.ts";

const MODEL = "openai-codex/gpt-6.2-sol";
const PROJECT = `[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n`;

export const setupMessaging = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: PROJECT, beta: PROJECT },
    drivers: ({ pi }) => ({ pi: pi.driver, claude: pi.driver, codex: pi.driver }),
  });
  const fake = world.pi;
  const { dispatch, query } = world;

  const regent = {
    create: (name: string, project = "alpha", extra: Record<string, unknown> = {}) =>
      dispatch("thread.create", { project, name, ...extra }).pipe(
        Effect.map((view) => view as { id: string; name: string }),
      ),
    /** A Message from Ben. */
    send: (threadId: string, body: string) => world.regent.send(threadId, body),
    archive: world.regent.archive,
    show: world.regent.show,
    attention: world.regent.attention,
    inbox: (all = false) =>
      query("ben.inbox", { all }).pipe(Effect.map((list) => list.messages as Array<any>)),
    readInbox: (messageIds: ReadonlyArray<string>) => dispatch("ben.inbox.read", { messageIds }),
  };

  /** Wakes a Thread with a Message from Ben, so it has a process and a Lease. */
  const wake = (threadId: string) => world.wake(fake, threadId);

  return {
    fake,
    notifier: world.notifier,
    regent,
    dispatch,
    wake,
    linkOf: world.linkOf,
    socketPath: world.socketPath,
    configDir: world.configDir,
  };
});
