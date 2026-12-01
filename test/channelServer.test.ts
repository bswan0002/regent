/**
 * The Claude Adapter's channel server, run as Claude Code runs it: a real subprocess spoken to
 * by a real MCP client (the relay spike's `test-client.ts` lesson), against an in-process Daemon.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns the channel server and an intermediate parent as real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as Effect from "effect/Effect";
import type { FakeProcess } from "./fakeDriver.ts";
import { setupMessaging } from "./messagingFixture.ts";
import { waitFor } from "./probe.ts";

const SERVER = NodePath.resolve(import.meta.dirname, "../src/adapters/claude/main.ts");

const baseEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};

/** The env Claude Code gives the server in a session regent launched as `process`. */
const sessionEnv = (socketPath: string, process: FakeProcess) => ({
  ...baseEnv(),
  REGENT_THREAD: process.spec.threadId,
  REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
  REGENT_SOCKET: socketPath,
  CLAUDE_CODE_SESSION_ID: process.sessionRef,
});

/** A connected MCP client and the server's stderr, closed with the scope. */
const startServer = (env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env,
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const client = new Client({ name: "regent-test", version: "0" });
      await client.connect(transport);
      return { client, stderr: () => stderr };
    }),
    ({ client }) => Effect.promise(() => client.close()),
  );

const textOf = (result: unknown) =>
  ((result as { content: Array<{ text: string }> }).content[0]?.text ?? "") as string;

describe("the Claude channel server", () => {
  it.effect(
    "serves regent_send and regent_threads, always loaded, to a session regent launched",
    () =>
      Effect.gen(function* () {
        const { fake, regent, wake, socketPath } = yield* setupMessaging;
        const a = yield* regent.create("a");
        const b = yield* regent.create("b");
        const processA = yield* wake(a.id);
        const { client } = yield* startServer(sessionEnv(socketPath, processA));

        expect(client.getServerCapabilities()).toMatchObject({
          experimental: { "claude/channel": {} },
        });
        expect(client.getInstructions()).toContain(
          'Message Ben, the human, with regent_send to "ben"',
        );
        const { tools } = yield* Effect.promise(() => client.listTools());
        expect(tools.map((tool) => [tool.name, tool._meta])).toEqual([
          ["regent_send", { "anthropic/alwaysLoad": true }],
          ["regent_threads", { "anthropic/alwaysLoad": true }],
        ]);

        const listed = yield* Effect.promise(() =>
          client.callTool({ name: "regent_threads", arguments: {} }),
        );
        expect(textOf(listed)).toContain("- b: pi, headless, idle");

        const sent = yield* Effect.promise(() =>
          client.callTool({ name: "regent_send", arguments: { to: "b", body: "Hello from a." } }),
        );
        expect(sent.isError).toBeUndefined();
        expect(textOf(sent)).toMatch(/^Delivered: b was idle and woke/);
        yield* waitFor(() =>
          fake.processes.some((p) => p.spec.threadId === b.id && p.prompts.length === 1),
        );

        const toBen = yield* Effect.promise(() =>
          client.callTool({ name: "regent_send", arguments: { to: "ben", body: "Done." } }),
        );
        expect(textOf(toBen)).toMatch(/^Delivered to Ben's Inbox/);
        expect(yield* regent.inbox()).toEqual([expect.objectContaining({ body: "Done." })]);
      }).pipe(Effect.scoped),
  );

  it.effect("serves no tools in a session regent did not launch", () =>
    Effect.gen(function* () {
      const { client } = yield* startServer(baseEnv());
      const { tools } = yield* Effect.promise(() => client.listTools());
      expect(tools).toEqual([]);
      expect(client.getServerCapabilities()?.experimental).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("exits when the client closes the transport", () =>
    Effect.gen(function* () {
      const { client, stderr } = yield* startServer(baseEnv());
      yield* Effect.promise(() => client.close());
      expect(stderr()).toMatch(/shutting down \((transport closed|stdin ended)\)/);
    }).pipe(Effect.scoped),
  );

  it.effect("exits when its parent dies without closing the pipes", () =>
    Effect.gen(function* () {
      // A shell starts the server in the background on the test's own pipes and exits at once,
      // so stdin stays open and only the parent-pid watchdog can notice.
      const parent = NodeChildProcess.spawn(
        "/bin/sh",
        ["-c", '"$0" "$1" 0<&3 &', process.execPath, SERVER],
        {
          env: { ...baseEnv(), REGENT_WATCHDOG_MS: "50" },
          // The server reads fd 3 as its stdin: a pipe the test holds open.
          stdio: ["ignore", "pipe", "pipe", "pipe"],
        },
      );
      const stderr = yield* Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            let text = "";
            parent.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
              text += chunk;
            });
            // Ends once every writer, the server included, has exited.
            parent.stderr!.once("end", () => resolve(text));
          }),
      );
      (parent.stdio[3] as NodeJS.WritableStream).end();
      expect(stderr).toContain("shutting down (parent exited)");
    }),
  );
});
