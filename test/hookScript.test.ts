/**
 * The Adapter plugin's real hook script (`plugins/regent/hooks/regent-hook.pl`) against a socket
 * that plays the Daemon, so a test chooses when and in what order the frames come.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real hook script against a real socket.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { PROTOCOL_VERSION } from "../src/protocol.ts";
import { tempStateDir } from "./harness.ts";
import { HOOK_SCRIPT, runHookScript } from "./hookScript.ts";

const TEST_PATH = process.env["PATH"] ?? "";

const WELCOME_FRAME = `${JSON.stringify({ type: "welcome" })}\n`;
const SESSION_START_RESULT = `${JSON.stringify({
  id: "hook",
  ok: true,
  result: { result: { hookOutput: { answered: true } } },
})}\n`;

/**
 * A socket that plays the Daemon to one hook run, so a test can choose when and in what order
 * the frames come. `asked` resolves with the hook's socket once its hello and call are in.
 */
const fakeHookDaemon = Effect.gen(function* () {
  const socketPath = NodePath.join(yield* tempStateDir, "daemon.sock");
  const asked = yield* Deferred.make<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    let lines = 0;
    socket.on("data", (data) => {
      lines += String(data).split("\n").length - 1;
      if (lines >= 2) Deferred.doneUnsafe(asked, Effect.succeed(socket));
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(socketPath, () => resume(Effect.void));
    }),
    () => Effect.sync(() => server.close()),
  );
  return {
    asked: Deferred.await(asked),
    /** Runs the hook for SessionStart against this socket, with `timeout` as its budget. */
    sessionStart: (timeout?: string) =>
      runHookScript("SessionStart", "{}", {
        PATH: TEST_PATH,
        REGENT_THREAD: "00000000-0000-0000-0000-000000000000",
        REGENT_TOKEN: "a".repeat(64),
        REGENT_SOCKET: socketPath,
        ...(timeout === undefined ? {} : { REGENT_HOOK_TIMEOUT: timeout }),
      }),
  };
});

describe("the Adapter plugin", () => {
  it("speaks the Daemon's protocol version", () => {
    const script = NodeFS.readFileSync(HOOK_SCRIPT, "utf8");
    expect(script).toContain(`my $PROTOCOL = ${PROTOCOL_VERSION};`);
  });

  // #81: the hook's deadline counted whole seconds, so a welcome that came just after the
  // deadline's second began left no time at all for the result, however soon it followed. The
  // wall clock's second boundary is what this test is about, so it reads the real clock. Every
  // timing has slack: the fixed hook has about 0.8 s to spare whatever the runner's load.
  it.live("waits its whole budget for the Daemon's answer, to the fraction of a second", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeHookDaemon;
      // The hook starts late in second s, with a 2 s budget, so its deadline is after s + 2.8.
      // The welcome comes just after s + 2 begins, the result right behind it.
      const now = yield* Clock.currentTimeMillis;
      const second = now - (now % 1000) + (now % 1000 < 800 ? 0 : 1000);
      const sleepUntil = (at: number) =>
        Clock.currentTimeMillis.pipe(
          // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- lines events up with a wall-clock second boundary, the case under test.
          Effect.flatMap((current) => Effect.sleep(Math.max(0, at - current))),
        );
      yield* sleepUntil(second + 800);
      const hook = yield* Effect.forkScoped(daemon.sessionStart("2"));
      const socket = yield* daemon.asked;
      yield* sleepUntil(second + 2010);
      socket.write(WELCOME_FRAME);
      socket.end(SESSION_START_RESULT);
      expect((yield* Fiber.join(hook)).stdout).toBe(`{"answered":true}`);
    }).pipe(Effect.scoped),
  );

  // #81: the Daemon welcomes the hook after a query, and answers its call after a commit, so
  // under load the answer can come first.
  it.live("finds the Daemon's answer even when it comes before the welcome", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeHookDaemon;
      const hook = yield* Effect.forkScoped(daemon.sessionStart());
      const socket = yield* daemon.asked;
      socket.write(SESSION_START_RESULT);
      socket.end(WELCOME_FRAME);
      expect((yield* Fiber.join(hook)).stdout).toBe(`{"answered":true}`);
    }).pipe(Effect.scoped),
  );

  it("registers the hook script for every event the Daemon reads", () => {
    const hooks = JSON.parse(
      NodeFS.readFileSync(NodePath.join(NodePath.dirname(HOOK_SCRIPT), "hooks.json"), "utf8"),
    ).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    for (const [event, entries] of Object.entries(hooks)) {
      expect(entries[0]!.hooks[0]!.command).toBe(
        `perl "\${CLAUDE_PLUGIN_ROOT}/hooks/regent-hook.pl" ${event}`,
      );
    }
    expect(Object.keys(hooks).toSorted()).toEqual([
      "PermissionRequest",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "StopFailure",
      "SubagentStart",
      "SubagentStop",
      "UserPromptSubmit",
    ]);
  });
});
