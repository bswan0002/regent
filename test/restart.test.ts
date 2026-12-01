/**
 * A CLI from a newer build restarting an older Daemon (#25). The old and new Daemons run in
 * process with overridden versions; the launcher the CLI uses to stop and start the Daemon is
 * swapped for one that closes and boots them, and records what it did.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- The fixture writes a real Project config.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Connection from "../src/client/Connection.ts";
import { connectOrStart, type DaemonLauncher, restartBlocker } from "../src/client/ensureDaemon.ts";
import type { ModuleFactory } from "../src/engine/Module.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { statePaths } from "../src/paths.ts";
import { PROTOCOL_VERSION, type Versions } from "../src/protocol.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { makeFakeDriver } from "./fakeDriver.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

const OLD: Versions = { protocol: PROTOCOL_VERSION, build: "aaaaaaa@1000" };
const NEW_BUILD: Versions = { protocol: PROTOCOL_VERSION, build: "bbbbbbb@2000" };
const NEW_PROTOCOL: Versions = { protocol: PROTOCOL_VERSION + 1, build: "aaaaaaa@1000" };

/**
 * Boots the old Daemon in its own scope, and a launcher that stops it by closing that scope and
 * starts a Daemon on `next` versions in the test's scope.
 */
const oldDaemon = (options: {
  readonly next: Versions;
  readonly modules?: ReadonlyArray<ModuleFactory>;
}) =>
  Effect.gen(function* () {
    const stateDir = yield* tempStateDir;
    const testScope = yield* Effect.scope;
    const oldScope = yield* Scope.fork(testScope, "sequential");
    const old = yield* bootDaemon({
      stateDir,
      versions: OLD,
      ...(options.modules === undefined ? {} : { modules: options.modules }),
    }).pipe(Scope.provide(oldScope));
    const log: Array<string> = [];
    const launcher: DaemonLauncher = {
      stop: () =>
        Effect.sync(() => log.push("stop")).pipe(Effect.andThen(Scope.close(oldScope, Exit.void))),
      spawn: () =>
        Effect.gen(function* () {
          log.push("spawn");
          yield* bootDaemon({ stateDir, versions: options.next }).pipe(Scope.provide(testScope));
          // No pid: it runs in this process, which must never be signalled.
          return { pid: undefined, code: undefined };
        }).pipe(Effect.orDie),
    };
    return { paths: statePaths(stateDir), socketPath: old.socketPath, launcher, log };
  });

/** An old Daemon with a pi Thread that has been sent a Message, so its process is live. */
const busyOldDaemon = Effect.gen(function* () {
  const root = yield* tempStateDir;
  const configDir = NodePath.join(root, "config");
  const project = NodePath.join(root, "alpha");
  NodeFS.mkdirSync(project, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(configDir, "projects", "alpha.toml"),
    `root = "${project}"\n[defaults]\nharness = "pi"\nmodel = "fake/model"\n`,
  );
  const fake = makeFakeDriver();
  const old = yield* oldDaemon({
    next: NEW_BUILD,
    modules: [
      makeThreadsModule({ configDir }),
      makeHeadlessModule({
        configDir,
        harnesses: makeHarnessRegistry({ drivers: { pi: fake.driver } }),
        hiddenTui: unusedHiddenTui,
      }),
    ],
  });
  const client = yield* connect(old.socketPath, OLD);
  const created = (yield* client.dispatch({
    commandId: "create",
    type: "thread.create",
    payload: { cwd: project },
  })) as { result: { id: string } };
  yield* client.dispatch({
    commandId: "send",
    type: "message.send",
    threadId: created.result.id,
    payload: { body: "Work." },
  });
  yield* waitFor(() => fake.prompts.length === 1);
  return { ...old, fake, client, threadId: created.result.id };
});

const statusOf = (connection: Connection.Connection) =>
  connection.call({ type: "status" }).pipe(Effect.map((status) => status as { build: string }));

describe("a CLI newer than the Daemon", () => {
  it.live("restarts an idle Daemon from an older build and completes the command", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({ next: NEW_BUILD });

      const connection = yield* connectOrStart(paths, { client: "cli", ...NEW_BUILD }, launcher);

      expect(log).toEqual(["stop", "spawn"]);
      expect(connection.welcome).toMatchObject({ build: "bbbbbbb@2000" });
      expect(yield* statusOf(connection)).toMatchObject({ build: "bbbbbbb@2000" });
    }).pipe(Effect.scoped),
  );

  it.live("restarts an idle Daemon on an older protocol, which refuses its handshake", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({ next: NEW_PROTOCOL });

      const connection = yield* connectOrStart(paths, { client: "cli", ...NEW_PROTOCOL }, launcher);

      expect(log).toEqual(["stop", "spawn"]);
      expect(connection.welcome).toMatchObject({ protocol: PROTOCOL_VERSION + 1 });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to restart a Daemon with a Headless turn in progress, and says what to run",
    () =>
      Effect.gen(function* () {
        const { fake, paths, launcher, log, client } = yield* busyOldDaemon;
        yield* fake.latest.startTurn;
        yield* fake.latest.handled;

        const refused = yield* Effect.flip(
          connectOrStart(paths, { client: "cli", ...NEW_BUILD }, launcher),
        );

        expect(log).toEqual([]);
        expect(refused._tag).toBe("DaemonRestartBlocked");
        expect(refused.message).toBe(
          `The regent Daemon runs an older version (protocol ${PROTOCOL_VERSION}, build aaaaaaa (committed 1970-01-01T00:16:40Z)) than this CLI (protocol ${PROTOCOL_VERSION}, build bbbbbbb (committed 1970-01-01T00:33:20Z)), and it cannot restart now: 1 Thread has a Headless turn in progress. Run \`regent daemon stop\` when no turn or background work is in progress and no Thread is Attached, then retry.`,
        );
        expect(refused.message).not.toContain("\n");
        // The old Daemon still serves a client of its own version.
        expect(yield* client.call({ type: "status" })).toMatchObject({ build: "aaaaaaa@1000" });
      }).pipe(Effect.scoped),
  );

  it.effect("refuses to restart a Daemon whose idle Harness has background work pending", () =>
    Effect.gen(function* () {
      const { fake, paths, launcher, log, client, threadId } = yield* busyOldDaemon;
      const peeked: Array<{ readonly type?: string }> = [];
      yield* client.subscribe("thread.peek", { threadId }).pipe(
        Stream.runForEach((event) => Effect.sync(() => peeked.push(event as { type?: string }))),
        Effect.forkScoped,
      );
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      yield* waitFor(() => peeked.some((event) => event.type === "turn-ended"));
      fake.latest.pendingWork = true;

      const refused = yield* Effect.flip(
        connectOrStart(paths, { client: "cli", ...NEW_BUILD }, launcher),
      );

      expect(log).toEqual([]);
      expect(refused.message).toContain(
        "cannot restart now: 1 Thread has Harness background work pending.",
      );
    }).pipe(Effect.scoped),
  );

  it.live("leaves a Daemon from a newer build or protocol alone", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({ next: NEW_BUILD });

      const sameProtocol = yield* connectOrStart(
        paths,
        { client: "cli", protocol: OLD.protocol, build: "ccccccc@999" },
        launcher,
      );
      expect(sameProtocol.welcome).toMatchObject({ build: "aaaaaaa@1000" });

      const olderProtocol = yield* Effect.flip(
        connectOrStart(
          paths,
          { client: "cli", protocol: OLD.protocol - 1, build: "ddddddd@9000" },
          launcher,
        ),
      );
      expect(olderProtocol).toMatchObject({
        _tag: "HandshakeRejected",
        error: { code: "protocol_mismatch" },
        daemon: {
          protocol: OLD.protocol,
          build: "aaaaaaa@1000",
          activity: { turns: 0, attached: 0, background: 0 },
        },
      });
      expect(log).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("restartBlocker", () => {
  it("allows a restart only when the Daemon reports no turn, no Attached Thread, and no background work", () => {
    expect(restartBlocker({ turns: 0, attached: 0, background: 0 })).toBeUndefined();
    expect(restartBlocker({ turns: 2, attached: 1, background: 1 })).toBe(
      "2 Threads have Headless turns in progress, 1 Thread is Attached or being Attached and 1 Thread has Harness background work pending",
    );
    expect(restartBlocker(undefined)).toBe("it does not report whether a turn is in progress");
  });
});
