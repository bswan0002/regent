/**
 * The Claude adapter's channel server, run as Claude Code runs it: a real subprocess spoken to
 * by a real MCP client (the relay spike's `test-client.ts` lesson), against an in-process daemon.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns the channel server and an intermediate parent as real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as Effect from "effect/Effect";
import { entryFile } from "../src/regentFiles.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { tempStateDir } from "./harness.ts";
import { HOOK_TEST_ENV } from "./hookScript.ts";
import { setupMessaging } from "./messagingFixture.ts";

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
  it.effect("serves every regent tool, always loaded, to a session regent launched", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, wake, socketPath, drain } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const processA = yield* wake(a.id);
      const { client } = yield* startServer(sessionEnv(socketPath, processA));

      expect(client.getServerCapabilities()).toMatchObject({
        experimental: { "claude/channel": {} },
      });
      expect(client.getInstructions()).toContain('Message the human with regent_send to "human"');
      const { tools } = yield* Effect.promise(() => client.listTools());
      expect(tools.map((tool) => [tool.name, tool._meta])).toEqual([
        ["regent_send", { "anthropic/alwaysLoad": true }],
        ["regent_threads", { "anthropic/alwaysLoad": true }],
        ["regent_delegate", { "anthropic/alwaysLoad": true }],
        ["regent_roles", { "anthropic/alwaysLoad": true }],
        ["regent_request", { "anthropic/alwaysLoad": true }],
        ["regent_ask", { "anthropic/alwaysLoad": true }],
        ["regent_answer", { "anthropic/alwaysLoad": true }],
        ["regent_cancel", { "anthropic/alwaysLoad": true }],
        ["regent_stop", { "anthropic/alwaysLoad": true }],
        ["regent_fail", { "anthropic/alwaysLoad": true }],
        ["regent_wait", { "anthropic/alwaysLoad": true }],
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
      yield* drain();
      expect(fake.processes.some((p) => p.spec.threadId === b.id && p.prompts.length === 1)).toBe(
        true,
      );

      const toHuman = yield* Effect.promise(() =>
        client.callTool({ name: "regent_send", arguments: { to: "human", body: "Done." } }),
      );
      expect(textOf(toHuman)).toMatch(/^Delivered to the human's inbox/);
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

/** The plugin as Claude Code's cache holds it: a copy of the directory, away from the repo. */
const PLUGIN = NodePath.resolve(import.meta.dirname, "../plugins/regent");

/** The launcher as it was before #398, which an unpulled checkout still holds (#471). */
const PRE_398_LAUNCHER = NodePath.resolve(
  import.meta.dirname,
  "fixtures/claude-plugin-pre-398/regent-channel.pl",
);

const cachedPlugin = Effect.gen(function* () {
  const dir = NodePath.join(yield* tempStateDir, "cache", "regent", "0.0.0");
  NodeFS.cpSync(PLUGIN, dir, { recursive: true });
  return dir;
});

/** Starts the channel server as `.mcp.json` says, from `pluginRoot`. */
const startFromPlugin = (pluginRoot: string, env: Record<string, string>) => {
  const config = JSON.parse(NodeFS.readFileSync(NodePath.join(pluginRoot, ".mcp.json"), "utf8"));
  const server = config.mcpServers.regent as { command: string; args: Array<string> };
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const transport = new StdioClientTransport({
        command: server.command,
        args: server.args.map((arg) => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot)),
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
};

describe("the Claude plugin from Claude Code's cache copy", () => {
  it.effect("starts the channel server regent names in a session regent launched", () =>
    Effect.gen(function* () {
      const { verbs, wake, socketPath } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      yield* verbs.human.create({ where: { project: "alpha" }, name: "b" });
      const processA = yield* wake(a.id);
      const plugin = yield* cachedPlugin;
      const { client } = yield* startFromPlugin(plugin, {
        ...sessionEnv(socketPath, processA),
        REGENT_CHANNEL_SERVER: entryFile("claudeChannel"),
        REGENT_NODE: process.execPath,
      });
      const { tools } = yield* Effect.promise(() => client.listTools());
      expect(tools.map((tool) => tool.name)).toEqual([
        "regent_send",
        "regent_threads",
        "regent_delegate",
        "regent_roles",
        "regent_request",
        "regent_ask",
        "regent_answer",
        "regent_cancel",
        "regent_stop",
        "regent_fail",
        "regent_wait",
      ]);
      const listed = yield* Effect.promise(() =>
        client.callTool({ name: "regent_threads", arguments: {} }),
      );
      expect(textOf(listed)).toContain("- b: pi, headless, idle");
    }).pipe(Effect.scoped),
  );

  it.effect("still runs a checkout's channel server for a daemon from before #398", () =>
    Effect.gen(function* () {
      const { wake, verbs, socketPath } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const processA = yield* wake(a.id);
      const plugin = yield* cachedPlugin;
      const { client } = yield* startFromPlugin(plugin, {
        ...sessionEnv(socketPath, processA),
        REGENT_ROOT: NodePath.resolve(import.meta.dirname, ".."),
        REGENT_NODE: process.execPath,
      });
      const { tools } = yield* Effect.promise(() => client.listTools());
      expect(tools.map((tool) => tool.name)).toContain("regent_send");
    }).pipe(Effect.scoped),
  );

  it.effect("starts with regent's tools from an older checkout's launcher, from before #398", () =>
    Effect.gen(function* () {
      const { wake, verbs } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const processA = yield* wake(a.id);
      const plugin = yield* cachedPlugin;
      NodeFS.copyFileSync(PRE_398_LAUNCHER, NodePath.join(plugin, "channel", "regent-channel.pl"));
      const { client, stderr } = yield* startFromPlugin(plugin, {
        ...processA.spec.env,
        CLAUDE_CODE_SESSION_ID: processA.sessionRef,
      });
      const { tools } = yield* Effect.promise(() => client.listTools());
      expect(
        tools.map((tool) => tool.name),
        stderr(),
      ).toContain("regent_send");
    }).pipe(Effect.scoped),
  );

  it.effect("is a quiet MCP server with no tools in the user's own sessions", () =>
    Effect.gen(function* () {
      const plugin = yield* cachedPlugin;
      const { client, stderr } = yield* startFromPlugin(plugin, baseEnv());
      expect(client.getServerVersion()).toMatchObject({ name: "regent" });
      expect((yield* Effect.promise(() => client.listTools())).tools).toEqual([]);
      yield* Effect.promise(() => client.ping());
      expect(stderr()).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect("stays quiet and says why when REGENT_CHANNEL_SERVER names no file", () =>
    Effect.gen(function* () {
      const plugin = yield* cachedPlugin;
      const { client, stderr } = yield* startFromPlugin(plugin, {
        ...baseEnv(),
        REGENT_THREAD: "00000000-0000-0000-0000-000000000000",
        REGENT_CHANNEL_SERVER: NodePath.join(plugin, "src/adapters/claude/main.ts"),
      });
      expect((yield* Effect.promise(() => client.listTools())).tools).toEqual([]);
      expect(stderr()).toContain("REGENT_CHANNEL_SERVER names no file");
    }).pipe(Effect.scoped),
  );

  it.effect("runs the hooks from the copy", () =>
    Effect.gen(function* () {
      const { regent, verbs, wake, socketPath } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const processA = yield* wake(a.id);
      const plugin = yield* cachedPlugin;
      const hooks = JSON.parse(
        NodeFS.readFileSync(NodePath.join(plugin, "hooks/hooks.json"), "utf8"),
      );
      const command = (hooks.hooks.UserPromptSubmit[0].hooks[0].command as string).replaceAll(
        "${CLAUDE_PLUGIN_ROOT}",
        plugin,
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            const child = NodeChildProcess.spawn("/bin/sh", ["-c", command], {
              env: { ...sessionEnv(socketPath, processA), ...HOOK_TEST_ENV },
              stdio: ["pipe", "ignore", "ignore"],
            });
            child.once("close", () => resolve());
            child.stdin.end(
              JSON.stringify({
                session_id: processA.sessionRef,
                prompt_id: "prompt-from-cache",
                prompt: "typed",
              }),
            );
          }),
      );
      // The hook waits for the daemon's answer before it exits, so the turn is recorded
      // (`HOOK_TEST_ENV` lets it wait for as long as the test may run).
      const shown = yield* regent.show(a.id);
      expect(shown.recentTurns[0]).toMatchObject({
        id: `${a.id}:prompt-from-cache`,
        status: "open",
      });
    }).pipe(Effect.scoped),
  );
});
