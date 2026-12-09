/**
 * The OpenCode driver on its real transport (`../src/opencode/server.ts`): an `opencode serve`
 * process on a loopback port, played by `fixtures/fake-opencode.ts`, so no model runs. These
 * cover what the scripted server cannot: the command line and env, the printed URL, the
 * password, the event stream, and the process's stop and exit. What the driver does with
 * OpenCode's events is in `openCodeDriver.test.ts`. They run on the live clock: they spawn real
 * processes.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns real fake-opencode processes and reads their log files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { makeOpenCodeDriver } from "../src/opencode/OpenCodeDriver.ts";
import {
  endpointUrl,
  listeningUrl,
  makeHttpClient,
  parseEventData,
  serverEnv,
} from "../src/opencode/server.ts";
import { delivering, watchEvents } from "./driverContract.ts";
import { tempStateDir } from "./harness.ts";

const FAKE_OPENCODE = NodePath.join(import.meta.dirname, "fixtures", "fake-opencode.ts");

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const start = (options: { readonly env?: Record<string, string> } = {}) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const logFile = NodePath.join(dir, "opencode.log");
    const spawned = yield* makeOpenCodeDriver({
      command: FAKE_OPENCODE,
      adapter: { command: "/usr/bin/true", args: ["adapter"] },
    }).start({
      threadId: "thread-1",
      cwd: dir,
      model: "openai/gpt-6-luna",
      permissionMode: "auto",
      sessionRef: undefined,
      mustResume: false,
      launchArgs: ["--log-level", "DEBUG"],
      env: {
        ...(process.env as Record<string, string>),
        FAKE_OPENCODE_LOG: logFile,
        OPENCODE_SERVER_PASSWORD: "inherited",
        ...options.env,
      },
    });
    const events = yield* watchEvents(spawned);
    /** The fake's argv, cwd and env, which it logs before it listens. */
    const launched = () =>
      JSON.parse(NodeFS.readFileSync(logFile, "utf8").split("\n")[0]!) as {
        readonly argv: ReadonlyArray<string>;
        readonly cwd: string;
        readonly password: string | undefined;
        readonly inheritedPassword: string | undefined;
        readonly config: string | undefined;
      };
    return { spawned, events, launched, dir };
  });

describe("the OpenCode driver's transport", () => {
  it.live("runs a turn over HTTP and server-sent events, then stops the server", () =>
    Effect.gen(function* () {
      const { spawned, events, launched, dir } = yield* start();
      const { argv, cwd, password, inheritedPassword, config } = launched();
      // A role's args after regent's own address.
      expect(argv).toEqual([
        "serve",
        "--hostname",
        "127.0.0.1",
        "--port",
        "0",
        "--log-level",
        "DEBUG",
      ]);
      expect(cwd).toBe(NodeFS.realpathSync(dir));
      // A password of regent's own, never the one it inherited.
      expect(password).toMatch(/^[\w-]{40,}$/);
      expect(inheritedPassword).toBeUndefined();
      expect(JSON.parse(config!).mcp.servers.regent.command).toEqual(["/usr/bin/true", "adapter"]);
      // A TUI joins the same server, with the password in the URL.
      expect(spawned.attachEndpoint).toMatch(
        new RegExp(`^http://opencode:${password}@127\\.0\\.0\\.1:\\d+$`),
      );

      const prompted = yield* spawned.prompt(delivering("hello"));
      expect(yield* events.next("turn-ended")).toEqual({
        type: "turn-ended",
        outcome: "completed",
        finalText: "echo: hello",
        promptRefs: [prompted.ref],
      });

      const exit = yield* spawned.stop;
      expect(isAlive(spawned.pid)).toBe(false);
      expect(exit.detail).toMatch(/exited/);
      yield* events.all;
    }).pipe(Effect.scoped),
  );

  it.live("is refused without the server's password", () =>
    Effect.gen(function* () {
      const { spawned } = yield* start();
      const url = new URL(spawned.attachEndpoint!);
      const origin = `${url.protocol}//${url.host}`;
      /** The error a request fails with, or undefined when it succeeds. */
      const failure = (password: string) =>
        makeHttpClient(origin, password)
          .request("GET", "/api/session/ses_x")
          .pipe(
            Effect.match({ onFailure: (error) => error, onSuccess: (): undefined => undefined }),
          );
      expect(yield* failure("wrong")).toMatchObject({ _tag: "OpenCodeError", status: 401 });
      // The right password gets OpenCode's own answer: no such session.
      expect(yield* failure(decodeURIComponent(url.password))).toMatchObject({ status: 404 });
    }).pipe(Effect.scoped),
  );

  it.live("reports a server that exits by itself, and ends its events", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      // The pid this test's driver spawned.
      process.kill(spawned.pid, "SIGKILL");
      const exit = yield* spawned.exited;
      expect(exit.detail).toMatch(/exited/);
      yield* events.all;
    }).pipe(Effect.scoped),
  );

  it.live("fails to start with what the server printed when it exits before it listens", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(start({ env: { FAKE_OPENCODE_FAIL: "1" } }));
      expect(failed).toMatchObject({
        _tag: "DriverError",
        detail: expect.stringContaining("no provider is configured"),
      });
    }).pipe(Effect.scoped),
  );
});

describe("the OpenCode server's wire", () => {
  it("reads the URL `serve` prints, and puts the password in the one a TUI joins", () => {
    expect(listeningUrl("Warning: x\nServer listening on http://127.0.0.1:53809\n")).toBe(
      "http://127.0.0.1:53809",
    );
    expect(listeningUrl("server password abc\n")).toBeUndefined();
    expect(endpointUrl("http://127.0.0.1:53809", "p/w+d")).toBe(
      "http://opencode:p%2Fw+d@127.0.0.1:53809",
    );
  });

  it("gives the server regent's password and config, never an inherited password", () => {
    expect(
      serverEnv(
        { HOME: "/h", OPENCODE_SERVER_PASSWORD: "theirs", OPENCODE_PASSWORD: "x" },
        "pw",
        "{}",
      ),
    ).toEqual({ HOME: "/h", OPENCODE_PASSWORD: "pw", OPENCODE_CONFIG_CONTENT: "{}" });
  });

  it("reads an event's type and data, and skips a frame it cannot read", () => {
    expect(
      parseEventData('{"id":"evt_1","type":"session.execution.started","data":{"sessionID":"s"}}'),
    ).toEqual([{ type: "session.execution.started", data: { sessionID: "s" } }]);
    expect(parseEventData("not json")).toEqual([]);
    expect(parseEventData('{"data":{}}')).toEqual([]);
  });
});
