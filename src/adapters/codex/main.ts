/**
 * The Codex Adapter's process entry. The Codex Driver names it in the thread's
 * `mcp_servers.regent` config, run on the Daemon's own Node (`src/codex/CodexDriver.ts`).
 *
 * It exits when Codex goes away: the transport closing (stdin reaching its end) is the usual
 * signal, and a parent-pid watchdog covers a parent that died without closing the pipe, as the
 * Claude channel server's entry does (`../claude/main.ts`).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { makeCodexAdapterServer } from "./mcpServer.ts";

/** How often the watchdog checks the parent. `REGENT_WATCHDOG_MS` overrides it for tests. */
const WATCHDOG_MS = Number(process.env["REGENT_WATCHDOG_MS"] ?? 1_000);

const adapter = makeCodexAdapterServer(process.env);
const parent = process.ppid;
let stopping = false;

const shutdown = (why: string) => {
  if (stopping) return;
  stopping = true;
  process.stderr.write(`regent codex adapter: shutting down (${why})\n`);
  void adapter
    .close()
    .catch(() => undefined)
    .finally(() => process.exit(0));
};

adapter.server.onclose = () => shutdown("transport closed");
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
// @effect-diagnostics-next-line globalTimers:off -- A plain unref'd Node timer outside any Effect runtime.
setInterval(() => {
  if (process.ppid !== parent || process.ppid === 1) shutdown("parent exited");
}, WATCHDOG_MS).unref();

process.stdin.once("end", () => shutdown("stdin ended"));
await adapter.start(new StdioServerTransport());
