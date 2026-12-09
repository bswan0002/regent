/**
 * Messaging scenario: two projects (alpha and beta) of pi Threads, with every harness on one fake
 * driver so Threads of different harnesses exchange Messages. For the messaging, channel server,
 * and pi extension tests.
 */
import * as Effect from "effect/Effect";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { makeWorld } from "./world.ts";

const MODEL = "openai-codex/gpt-6.2-sol";
const PROJECT = `[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n`;

export const setupMessagingWith = (
  piOptions: FakeDriverOptions = {},
  /** Reuse a root and state directory, to boot a second daemon on them. */
  dirs?: { readonly root: string; readonly stateDir: string },
) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      ...dirs,
      projects: { alpha: PROJECT, beta: PROJECT },
      pi: piOptions,
      drivers: ({ pi }) => ({
        pi: pi.driver,
        claude: pi.driver,
        codex: pi.driver,
        opencode: pi.driver,
      }),
    });
    const fake = world.pi;
    const { dispatch, query } = world;

    /** Queries, and the daemon commands no verb runs. Verbs run through `verbs` (#249). */
    const regent = {
      archive: world.regent.archive,
      show: world.regent.show,
      peek: world.regent.peek,
      attention: world.regent.attention,
      inbox: (all = false) =>
        query("human.inbox", { all }).pipe(Effect.map((list) => list.messages)),
      readInbox: (messageIds: ReadonlyArray<string>) =>
        dispatch("human.inbox.read", { messageIds }),
    };

    /** Wakes a Thread with a Message from the user, so it has a process and a lease. */
    const wake = (threadId: string) => world.wake(fake, threadId);

    return {
      fake,
      notifier: world.notifier,
      regent,
      verbs: world.verbs,
      drain: world.drain,
      dispatch,
      query,
      wake,
      linkOf: world.linkOf,
      socketPath: world.socketPath,
      configDir: world.configDir,
    };
  });

export const setupMessaging = setupMessagingWith();
