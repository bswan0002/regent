/**
 * The Codex and OpenCode adapter entries turn on Node's compile cache before their server loads
 * (#931), under the CLI's directory and with its opt-out (`bin/regent.ts`, `test/cliBin.test.ts`).
 * Each test runs the real entry as a process, as the harness would, and answers `tools/list`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real adapter entries as subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { entryFile } from "../src/regentFiles.ts";

/** Runs an adapter until it answers `tools/list`, then closes its stdin; resolves on its exit. */
const listTools = (
  entry: "codexAdapter" | "opencodeAdapter",
  env: Record<string, string>,
): Promise<{ readonly code: number | null; readonly tools: number }> =>
  new Promise((resolve, reject) => {
    // No inherited environment: this process's NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE
    // would decide the adapter's cache in place of the test's, as a harness's env would.
    const child = NodeChildProcess.spawn(process.execPath, [entryFile(entry)], {
      env: {
        PATH: process.env["PATH"] ?? "",
        REGENT_HEADLESS: "1",
        REGENT_THREAD: "thread-1",
        REGENT_TOKEN: "token-1",
        REGENT_SOCKET: NodePath.join(NodeOS.tmpdir(), "regent-no-daemon.sock"),
        REGENT_OPENCODE_SESSION: "ses_test",
        ...env,
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffered = "";
    let tools = 0;
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const message = JSON.parse(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        } else if (message.id === 2) {
          tools = message.result.tools.length;
          child.stdin.end();
        }
      }
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, tools }));
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
  });

describe.each(["codexAdapter", "opencodeAdapter"] as const)("the %s entry", (entry) => {
  it("keeps Node's compile cache under XDG_CACHE_HOME, unless NODE_DISABLE_COMPILE_CACHE is set", async () => {
    const cacheHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgac-"));
    onTestFinished(() => NodeFS.rmSync(cacheHome, { recursive: true, force: true }));
    const cacheDir = NodePath.join(cacheHome, "regent", "compile-cache");
    const cached = () =>
      NodeFS.existsSync(cacheDir) ? NodeFS.readdirSync(cacheDir, { recursive: true }).length : 0;

    const off = await listTools(entry, {
      XDG_CACHE_HOME: cacheHome,
      NODE_DISABLE_COMPILE_CACHE: "1",
    });
    expect({ ...off, cached: cached() }).toEqual({
      code: 0,
      tools: expect.any(Number),
      cached: 0,
    });
    expect(off.tools).toBeGreaterThan(0);

    expect(await listTools(entry, { XDG_CACHE_HOME: cacheHome })).toEqual(off);
    expect(cached()).toBeGreaterThan(0);
    // A warm start serves the same tools from the cache.
    expect(await listTools(entry, { XDG_CACHE_HOME: cacheHome })).toEqual(off);
  });
});
