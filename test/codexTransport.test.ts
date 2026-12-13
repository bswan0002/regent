/**
 * The Codex driver on its real transport (`../src/codex/appServer/transport.ts`): a
 * `codex app-server` process on a unix socket, played by `fixtures/fake-codex.ts`, so no model
 * runs. These cover what the scripted app-server cannot: the command line, the WebSocket
 * framing, the socket, and the process's stop and exit. What the driver does with Codex's
 * records is in `codexDriver.test.ts`. They run on the live clock: they spawn real processes.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns real fake-codex processes and reads their log files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { makeCodexDriver } from "../src/codex/CodexDriver.ts";
import { delivering, watchEvents } from "./driverContract.ts";
import { tempStateDir } from "./harness.ts";

const FAKE_CODEX = NodePath.join(import.meta.dirname, "fixtures", "fake-codex.ts");

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const start = (launchArgs: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const logFile = NodePath.join(dir, "codex.log");
    const spawned = yield* makeCodexDriver({
      command: FAKE_CODEX,
      adapter: { command: "/usr/bin/true", args: ["adapter"] },
    }).start({
      threadId: "thread-1",
      cwd: dir,
      model: "gpt-6-luna",
      permissionMode: "auto",
      sessionRef: undefined,
      mustResume: false,
      launchArgs,
      env: { ...(process.env as Record<string, string>), FAKE_CODEX_LOG: logFile },
    });
    const events = yield* watchEvents(spawned);
    /** The fake's argv and cwd, which it logs before it listens. */
    const launched = () =>
      JSON.parse(NodeFS.readFileSync(logFile, "utf8").split("\n")[0]!) as {
        readonly argv: ReadonlyArray<string>;
        readonly cwd: string;
      };
    return { spawned, events, launched, dir };
  });

describe("the Codex driver's transport", () => {
  it.live(
    "runs a turn over a WebSocket on the app-server's unix socket, then stops it and removes the socket",
    () =>
      Effect.gen(function* () {
        const { spawned, events, launched, dir } = yield* start([
          "-c",
          "model_verbosity=low",
          "--enable",
          "unified_exec",
        ]);
        const { argv, cwd } = launched();
        expect(argv.slice(0, 2)).toEqual(["app-server", "--listen"]);
        expect(argv[2]).toMatch(/^unix:\/\/.*\/s\.sock$/);
        // A role's args, ahead of regent's own.
        expect(argv.slice(3)).toEqual([
          "-c",
          "model_verbosity=low",
          "--enable",
          "unified_exec",
          "-c",
          "check_for_update_on_startup=false",
        ]);
        expect(cwd).toBe(NodeFS.realpathSync(dir));
        // A TUI joins the same socket.
        expect(spawned.attachEndpoint).toBe(argv[2]);
        const socket = argv[2]!.replace("unix://", "");
        expect(NodeFS.existsSync(socket)).toBe(true);

        const prompted = yield* spawned.prompt(delivering("hello"));
        expect(yield* events.next("turn-ended")).toEqual({
          type: "turn-ended",
          outcome: "completed",
          finalText: "echo: hello",
          finalItemId: "a-turn-1",
          promptRefs: [prompted.ref],
        });

        const exit = yield* spawned.stop;
        expect(isAlive(spawned.pid)).toBe(false);
        expect(exit.detail).toMatch(/exited/);
        // Gone with the process, before the scope closes: a daemon may exit first.
        expect(NodeFS.existsSync(NodePath.dirname(socket))).toBe(false);
        yield* events.all;
      }).pipe(Effect.scoped),
  );

  it.live("reports an app-server that exits by itself, and ends its events", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      // The pid this test's driver spawned.
      process.kill(spawned.pid, "SIGKILL");
      const exit = yield* spawned.exited;
      expect(exit.detail).toMatch(/exited/);
      yield* events.all;
    }).pipe(Effect.scoped),
  );
});
