/**
 * A Daemon with two Projects (alpha and beta) of pi Threads on a fake Driver, the Attention and
 * Adapter modules, and a fake notifier, for the messaging, channel server, and pi extension tests.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config and Project files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import { makeAdapterModule } from "../src/adapters/AdapterModule.ts";
import { makeAttentionModule } from "../src/attention/AttentionModule.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { type FakeProcess, makeFakeDriver } from "./fakeDriver.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

const MODEL = "openai-codex/gpt-6.2-sol";

const realNow = TestClock.withLive(Clock.currentTimeMillis);
const realPause = TestClock.withLive(Effect.sleep("5 millis"));

/** Reads until the value passes `check`, as `waitFor` does for in-memory state. */
export const eventually = <A, E>(read: Effect.Effect<A, E>, check: (value: A) => boolean) =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + 5_000;
    while (true) {
      const value = yield* read;
      if (check(value)) return value;
      if ((yield* realNow) > deadline) {
        return yield* Effect.die(new Error(`eventually timed out; last ${String(value)}`));
      }
      yield* realPause;
    }
  });

let counter = 0;
const nextId = () => `msg-cmd-${++counter}`;

export const setupMessaging = Effect.gen(function* () {
  const root = yield* tempStateDir;
  const configDir = NodePath.join(root, "config");
  const alpha = NodePath.join(root, "alpha");
  const beta = NodePath.join(root, "beta");
  for (const dir of [alpha, beta, NodePath.join(configDir, "projects")]) {
    NodeFS.mkdirSync(dir, { recursive: true });
  }
  for (const [name, dir] of [
    ["alpha", alpha],
    ["beta", beta],
  ] as const) {
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", `${name}.toml`),
      `root = "${dir}"\n[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n`,
    );
  }
  const fake = makeFakeDriver();
  const notifier = makeFakeNotifier();
  const daemon = yield* bootDaemon({
    stateDir: yield* tempStateDir,
    modules: [
      makeThreadsModule({ configDir }),
      makeHeadlessModule({
        configDir,
        // Every Harness on the fake Driver, so Threads of different Harnesses exchange Messages.
        harnesses: makeHarnessRegistry({
          drivers: { pi: fake.driver, claude: fake.driver, codex: fake.driver },
        }),
        hiddenTui: unusedHiddenTui,
      }),
      makeAttentionModule({ configDir, notify: notifier.notify }),
      makeAdapterModule,
    ],
  });
  const client = yield* connect(daemon.socketPath);
  const result = (reply: unknown) =>
    "error" in (reply as object) ? reply : (reply as { result: unknown }).result;
  const dispatch = (type: string, payload: unknown, threadId?: string) =>
    client
      .dispatch({
        commandId: nextId(),
        type,
        ...(threadId === undefined ? {} : { threadId }),
        payload,
      })
      .pipe(Effect.map(result));
  const query = (name: string, input: unknown) =>
    client.call({ type: "query", name, input }).pipe(Effect.map((value) => value as any));

  const regent = {
    create: (name: string, project = "alpha", extra: Record<string, unknown> = {}) =>
      dispatch("thread.create", { project, name, ...extra }).pipe(
        Effect.map((view) => view as { id: string; name: string }),
      ),
    /** A Message from Ben. */
    send: (threadId: string, body: string) => dispatch("message.send", { body }, threadId),
    archive: (threadId: string) => dispatch("thread.archive", {}, threadId),
    show: (threadId: string) => query("thread.show", { ref: threadId }),
    attention: (all = false) =>
      query("attention.list", { all }).pipe(Effect.map((list) => list.items as Array<any>)),
    inbox: (all = false) =>
      query("ben.inbox", { all }).pipe(Effect.map((list) => list.messages as Array<any>)),
    readInbox: (messageIds: ReadonlyArray<string>) => dispatch("ben.inbox.read", { messageIds }),
  };

  /** Wakes a Thread with a Message from Ben, so it has a process and a Lease. */
  const wake = (threadId: string) =>
    Effect.gen(function* () {
      const before = fake.processes.length;
      yield* regent.send(threadId, "Start.");
      yield* waitFor(() => fake.processes.length > before && fake.latest.prompts.length > 0);
      return fake.latest;
    });

  /** The Adapter of a running process, as the channel server or pi extension makes it. */
  const linkOf = (
    process: FakeProcess,
    overrides: Partial<AgentLink.AgentLinkOptions> = {},
  ): Effect.Effect<AgentLink.AgentLink, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync(() =>
        AgentLink.make({
          socketPath: daemon.socketPath,
          threadId: process.spec.threadId,
          token: process.spec.env["REGENT_TOKEN"]!,
          harness: "pi",
          session: () => process.sessionRef,
          ...overrides,
        }),
      ),
      (link) => link.close,
    );

  return {
    fake,
    notifier,
    regent,
    dispatch,
    wake,
    linkOf,
    socketPath: daemon.socketPath,
    configDir,
  };
});
