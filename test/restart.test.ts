/**
 * A CLI from a newer build restarting an older daemon (#25). The old and new daemons run in
 * process with overridden versions; the launcher the CLI uses to stop and start the daemon is
 * swapped for one that closes and boots them, and records what it did.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { DaemonClient } from "../src/client/DaemonClient.ts";
import * as Console from "effect/Console";
import { MessageSend, messagePayload } from "../src/headless/operations.ts";
import { ThreadShow } from "../src/threads/operations.ts";
import { connectOrStart, type DaemonLauncher, restartBlocker } from "../src/client/ensureDaemon.ts";
import { restartDaemon, type RestartPlan } from "../src/client/restartDaemon.ts";
import { statePaths } from "../src/paths.ts";
import { PROTOCOL_VERSION, type Versions } from "../src/protocol.ts";
import { bootDaemon, stoppedInProcess, tempStateDir } from "./harness.ts";
import { setupAttach } from "./attachFixture.ts";
import { makeWorld } from "./world.ts";
import { createdThread } from "./createFixture.ts";

const OLD: Versions = { protocol: PROTOCOL_VERSION, build: "aaaaaaa@1000" };
const NEW_BUILD: Versions = { protocol: PROTOCOL_VERSION, build: "bbbbbbb@2000" };
const NEW_PROTOCOL: Versions = { protocol: PROTOCOL_VERSION + 1, build: "aaaaaaa@1000" };

/**
 * The scope the old daemon runs in, and a launcher that stops it by closing that scope and
 * starts a daemon on `next` versions in the test's scope. Boot the old daemon in `oldScope`.
 */
const restartable = (next: Versions) =>
  Effect.gen(function* () {
    const stateDir = yield* tempStateDir;
    const testScope = yield* Effect.scope;
    const oldScope = yield* Scope.fork(testScope, "sequential");
    const log: Array<string> = [];
    const launcher: DaemonLauncher = {
      stop: () =>
        Effect.sync(() => log.push("stop")).pipe(
          Effect.andThen(Scope.close(oldScope, Exit.void)),
          Effect.as(stoppedInProcess),
        ),
      spawn: () =>
        Effect.gen(function* () {
          log.push("spawn");
          yield* bootDaemon({ stateDir, versions: next }).pipe(Scope.provide(testScope));
          // No pid: it runs in this process, which must never be signalled.
          return { pid: undefined, code: undefined };
        }).pipe(Effect.orDie),
    };
    return { stateDir, oldScope, paths: statePaths(stateDir), launcher, log };
  });

/** An old daemon with no modules, and a launcher that replaces it with one on `next`. */
const oldDaemon = (options: { readonly next: Versions; readonly old?: Versions }) =>
  Effect.gen(function* () {
    const { stateDir, oldScope, ...rest } = yield* restartable(options.next);
    const old = yield* bootDaemon({ stateDir, versions: options.old ?? OLD }).pipe(
      Scope.provide(oldScope),
    );
    return { ...rest, socketPath: old.socketPath };
  });

/**
 * An old daemon with a pi Thread that has been sent a Message, so its process is live, and a
 * launcher that replaces it with one on `next`.
 */
const busyOldDaemon = (next: Versions = NEW_BUILD, previous: Versions = OLD) =>
  Effect.gen(function* () {
    const { stateDir, oldScope, ...rest } = yield* restartable(next);
    // The root outlives the old daemon's scope.
    const root = yield* tempStateDir;
    const old = yield* makeWorld({
      root,
      stateDir,
      versions: previous,
      projects: { alpha: `[defaults]\nharness = "pi"\nmodel = "fake/model"\n` },
      drivers: ({ pi }) => ({ pi: pi.driver }),
    }).pipe(Scope.provide(oldScope));
    const created = createdThread(
      yield* old.dispatch("thread.create", { cwd: old.dir("alpha") }),
    ) as {
      id: string;
    };
    yield* old.verbs.human.send({ to: { ref: created.id }, body: "Work." });
    yield* old.drain();
    expect(old.pi.prompts).toHaveLength(1);
    return {
      ...rest,
      drain: old.drain,
      socketPath: old.socketPath,
      fake: old.pi,
      client: old.client,
      threadId: created.id,
    };
  });

/**
 * An old daemon with an idle Codex Thread whose TUI is attached in shared mode (#60): it holds no
 * lease, so only the attach records it (#243). A launcher replaces the daemon with one on `next`.
 */
const codexAttachedOldDaemon = (next: Versions) =>
  Effect.gen(function* () {
    const { stateDir, oldScope, ...rest } = yield* restartable(next);
    // The root outlives the old daemon's scope.
    const root = yield* tempStateDir;
    const thread = yield* Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        harness: "codex",
        versions: OLD,
        root,
        stateDir,
      });
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.attach?.status).toBe("running");
      expect(detail.attach).toMatchObject({ shared: true });
      expect(detail.lease).toMatchObject({ holder: "headless" });
      return thread;
    }).pipe(Scope.provide(oldScope));
    return { ...rest, threadId: thread.id };
  });

/** Runs `effect` with a console whose stderr lines it collects in `lines`. */
const capturingStderr = (lines: Array<string>) =>
  Effect.provideService(Console.Console, {
    ...globalThis.console,
    error: (...args: ReadonlyArray<unknown>) => lines.push(args.join(" ")),
  });

const statusOf = (daemon: DaemonClient) => daemon.status;

describe("a CLI newer than the daemon", () => {
  it.live("restarts an idle daemon from an older build and completes the command", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({ next: NEW_BUILD });

      const connection = yield* connectOrStart(paths, { client: "cli", ...NEW_BUILD }, launcher);

      expect(log).toEqual(["stop", "spawn"]);
      expect(connection.welcome).toMatchObject({ build: "bbbbbbb@2000" });
      expect(yield* statusOf(connection)).toMatchObject({ build: "bbbbbbb@2000" });
    }).pipe(Effect.scoped),
  );

  it.live("restarts an idle daemon on an older protocol, which refuses its handshake", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({ next: NEW_PROTOCOL });

      const connection = yield* connectOrStart(paths, { client: "cli", ...NEW_PROTOCOL }, launcher);

      expect(log).toEqual(["stop", "spawn"]);
      expect(connection.welcome).toMatchObject({ protocol: PROTOCOL_VERSION + 1 });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "uses a busy daemon from an older build on the same protocol as is, and says how to restart it",
    () =>
      Effect.gen(function* () {
        const { fake, paths, launcher, log, threadId } = yield* busyOldDaemon();
        yield* fake.latest.startTurn;
        yield* fake.latest.handled;
        const stderr: Array<string> = [];

        const daemon = yield* connectOrStart(paths, { client: "cli", ...NEW_BUILD }, launcher).pipe(
          capturingStderr(stderr),
        );

        expect(log).toEqual([]);
        expect(daemon.welcome).toMatchObject({ build: "aaaaaaa@1000" });
        expect(stderr).toEqual([
          "regent: the daemon runs an older build (aaaaaaa (committed 1970-01-01T00:16:40Z)) than this CLI (bbbbbbb (committed 1970-01-01T00:33:20Z)) and did not restart, because 1 Thread has a headless turn in progress. Run `regent daemon restart` to move it to the new build.",
        ]);
        // An attach wrapper uses it too, but keeps its TUI's pane clear of the line.
        yield* connectOrStart(paths, { client: "wrapper", ...NEW_BUILD }, launcher).pipe(
          capturingStderr(stderr),
        );
        expect(stderr).toHaveLength(1);
        // `regent show` and `regent send` work against it.
        expect(yield* daemon.query(ThreadShow, { ref: threadId })).toMatchObject({ id: threadId });
        yield* daemon.dispatch(MessageSend, messagePayload({ body: "More." }), { threadId });
      }).pipe(Effect.scoped),
  );

  it.effect("refuses to restart a busy daemon on an older protocol, and says what to run", () =>
    Effect.gen(function* () {
      const { fake, paths, launcher, log, client } = yield* busyOldDaemon(NEW_PROTOCOL);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;

      const refused = yield* Effect.flip(
        connectOrStart(paths, { client: "cli", ...NEW_PROTOCOL }, launcher),
      );

      expect(log).toEqual([]);
      expect(refused._tag).toBe("DaemonRestartBlocked");
      expect(refused.message).toBe(
        `The Regent daemon runs an older version (protocol ${PROTOCOL_VERSION}, build aaaaaaa (committed 1970-01-01T00:16:40Z)) than this CLI (protocol ${PROTOCOL_VERSION + 1}, build aaaaaaa (committed 1970-01-01T00:16:40Z)), so this CLI cannot use it, and it did not restart, because 1 Thread has a headless turn in progress. Run \`regent daemon restart\` to restart it anyway: interrupted headless turns continue in the new daemon.`,
      );
      expect(refused.message).not.toContain("\n");
      // The old daemon still serves a client of its own version.
      expect(yield* client.status).toMatchObject({ build: "aaaaaaa@1000" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to restart a daemon on an older protocol whose idle harness has background work pending",
    () =>
      Effect.gen(function* () {
        const { fake, paths, launcher, log, client, threadId, drain } =
          yield* busyOldDaemon(NEW_PROTOCOL);
        yield* fake.latest.startTurn;
        yield* fake.latest.endTurn();
        yield* fake.latest.handled;
        yield* drain();
        expect((yield* client.query(ThreadShow, { ref: threadId })).turnState).toBe("idle");
        fake.latest.pendingWork = true;

        const refused = yield* Effect.flip(
          connectOrStart(paths, { client: "cli", ...NEW_PROTOCOL }, launcher),
        );

        expect(log).toEqual([]);
        expect(refused.message).toContain(
          "did not restart, because 1 Thread has harness background work pending.",
        );
      }).pipe(Effect.scoped),
  );

  it.live("leaves a daemon from a newer build or protocol alone", () =>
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

/** Installed builds, which carry the version the build stamped (#399). */
describe("a CLI and a daemon from installs", () => {
  const install = (build: string): Versions => ({ protocol: PROTOCOL_VERSION, build });

  it.live("restarts an idle daemon from an older version, as after `npm i -g`", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({
        old: install("0.1.0"),
        next: install("0.2.0"),
      });

      const connection = yield* connectOrStart(
        paths,
        { client: "cli", ...install("0.2.0") },
        launcher,
      );

      expect(log).toEqual(["stop", "spawn"]);
      expect(yield* statusOf(connection)).toMatchObject({ build: "0.2.0" });
    }).pipe(Effect.scoped),
  );

  it.live("restarts a local build's daemon for a release", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({
        old: install("0.0.0-local.1900000000+abc1234"),
        next: install("0.1.0"),
      });

      yield* connectOrStart(paths, { client: "cli", ...install("0.1.0") }, launcher);

      expect(log).toEqual(["stop", "spawn"]);
    }).pipe(Effect.scoped),
  );

  it.live("never moves a daemon from a newer version to an older one", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({
        old: install("0.2.0"),
        next: install("0.1.0"),
      });

      const connection = yield* connectOrStart(
        paths,
        { client: "cli", ...install("0.1.0") },
        launcher,
      );
      expect(connection.welcome).toMatchObject({ build: "0.2.0" });
      const refused = yield* Effect.flip(
        restartDaemon(paths, { client: "cli", ...install("0.1.0") }, () => Effect.void, {
          launcher,
        }),
      );
      expect(refused).toMatchObject({ _tag: "DaemonRestartRefused" });
      expect(log).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live(
    "moves a newer daemon to an older version when asked to downgrade, as a rollback (#555)",
    () =>
      Effect.gen(function* () {
        const { paths, launcher, log } = yield* busyOldDaemon(install("0.1.0"), install("0.2.0"));

        const outcome = yield* restartDaemon(
          paths,
          { client: "cli", ...install("0.1.0") },
          () => Effect.void,
          { launcher, downgrade: true },
        );

        expect(log).toEqual(["stop", "spawn"]);
        expect(outcome).toMatchObject({ _tag: "Restarted", to: { build: "0.1.0" } });
      }).pipe(Effect.scoped),
  );

  it.live(
    "leaves an installed daemon to a checkout's CLI, and a checkout's daemon to an install's",
    () =>
      Effect.gen(function* () {
        const installed = yield* oldDaemon({ old: install("0.1.0"), next: NEW_BUILD });
        const fromCheckout = yield* connectOrStart(
          installed.paths,
          { client: "cli", ...NEW_BUILD },
          installed.launcher,
        );
        expect(fromCheckout.welcome).toMatchObject({ build: "0.1.0" });
        expect(installed.log).toEqual([]);

        const checkout = yield* oldDaemon({ next: install("9.0.0") });
        const fromInstall = yield* connectOrStart(
          checkout.paths,
          { client: "cli", ...install("9.0.0") },
          checkout.launcher,
        );
        expect(fromInstall.welcome).toMatchObject({ build: "aaaaaaa@1000" });
        expect(checkout.log).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

describe("a Codex TUI attached in shared mode to an idle daemon (#243)", () => {
  it.effect(
    "counts as attached in the handshake, so a CLI on another protocol cannot restart it",
    () =>
      Effect.gen(function* () {
        const { paths, launcher, log } = yield* codexAttachedOldDaemon(NEW_PROTOCOL);

        const refused = yield* Effect.flip(
          connectOrStart(paths, { client: "cli", ...NEW_PROTOCOL }, launcher),
        );

        expect(log).toEqual([]);
        expect(refused).toMatchObject({ _tag: "DaemonRestartBlocked", attached: true });
        expect(refused.message).toContain(
          "did not restart, because 1 Thread is attached or being attached.",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a CLI from a newer build from restarting it", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* codexAttachedOldDaemon(NEW_BUILD);
      const stderr: Array<string> = [];

      const daemon = yield* connectOrStart(paths, { client: "cli", ...NEW_BUILD }, launcher).pipe(
        capturingStderr(stderr),
      );

      expect(log).toEqual([]);
      expect(daemon.welcome).toMatchObject({
        build: OLD.build,
        activity: { turns: 0, attached: 1, background: 0 },
      });
      expect(stderr).toEqual([
        expect.stringContaining("did not restart, because 1 Thread is attached or being attached."),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("makes regent daemon restart on another protocol refuse", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* codexAttachedOldDaemon(NEW_PROTOCOL);

      const refused = yield* Effect.flip(
        restartDaemon(paths, { client: "cli", ...NEW_PROTOCOL }, () => Effect.void, { launcher }),
      );

      expect(log).toEqual([]);
      expect(refused.message).toBe(
        `Regent did not restart the daemon, which keeps running: it runs protocol ${PROTOCOL_VERSION}, so this CLI cannot ask which of its 1 attached Thread a restart would detach. Detach them with that build's \`regent detach\`, or run \`regent daemon stop\` to stop it anyway, then retry.`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("makes regent daemon restart on the same protocol refuse and name the Thread", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* codexAttachedOldDaemon(NEW_BUILD);

      const refused = yield* Effect.flip(
        restartDaemon(paths, { client: "cli", ...NEW_BUILD }, () => Effect.void, { launcher }),
      );

      expect(log).toEqual([]);
      expect(refused.message).toContain("it would end the attach of alpha:");
    }).pipe(Effect.scoped),
  );
});

describe("regent daemon restart against a daemon on another protocol", () => {
  it.live("restarts it when its handshake reports nothing attached", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({ next: NEW_PROTOCOL });
      const plans: Array<RestartPlan> = [];

      const outcome = yield* restartDaemon(
        paths,
        { client: "cli", ...NEW_PROTOCOL },
        (plan) => Effect.sync(() => plans.push(plan)),
        { launcher },
      );

      expect(log).toEqual(["stop", "spawn"]);
      expect(plans).toEqual([
        {
          daemon: { pid: process.pid, protocol: PROTOCOL_VERSION, build: "aaaaaaa@1000" },
          turns: 0,
          continued: [],
          approvals: [],
          attached: [],
          background: 0,
        },
      ]);
      expect(outcome).toMatchObject({ _tag: "Restarted", to: { protocol: PROTOCOL_VERSION + 1 } });
    }).pipe(Effect.scoped),
  );

  it.live("refuses to move a daemon to an older build or protocol", () =>
    Effect.gen(function* () {
      const { paths, launcher, log } = yield* oldDaemon({ next: NEW_BUILD });
      const restart = (versions: Versions) =>
        Effect.flip(
          restartDaemon(paths, { client: "cli", ...versions }, () => Effect.void, { launcher }),
        );

      expect((yield* restart({ protocol: OLD.protocol, build: "ccccccc@999" })).message).toBe(
        "Regent did not restart the daemon, which keeps running: it runs a newer version (protocol " +
          `${PROTOCOL_VERSION}, build aaaaaaa (committed 1970-01-01T00:16:40Z)) than this CLI (protocol ${PROTOCOL_VERSION}, build ccccccc (committed 1970-01-01T00:16:39Z)). Run \`regent daemon restart\` from the checkout or install that runs it, or add --downgrade to move it to this CLI's version.`,
      );
      expect(yield* restart({ protocol: OLD.protocol - 1, build: "ddddddd@9000" })).toMatchObject({
        _tag: "DaemonRestartRefused",
      });
      expect(log).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("restartBlocker", () => {
  it("allows a restart only when the daemon reports no turn, no attached Thread, and no background work", () => {
    expect(restartBlocker({ turns: 0, attached: 0, background: 0 })).toBeUndefined();
    expect(restartBlocker({ turns: 2, attached: 1, background: 1 })).toBe(
      "2 Threads have headless turns in progress, 1 Thread is attached or being attached and 1 Thread has harness background work pending",
    );
    expect(restartBlocker(undefined)).toBe("it does not report whether a turn is in progress");
  });
});
