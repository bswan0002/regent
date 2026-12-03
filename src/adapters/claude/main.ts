/**
 * The channel server's process entry. The plugin's launcher
 * (`plugins/regent/channel/regent-channel.pl`, which `.mcp.json` runs) execs it, as
 * `REGENT_CHANNEL_SERVER` names it, in a session regent launched.
 *
 * It exits when Claude Code goes away. The transport closing (stdin reaching its end) is the
 * usual signal; a parent-pid watchdog covers a parent that died without closing the pipe, the
 * relay spike's lesson (`docs/research/harness-integration-notes.md`).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { makeChannelServer } from "./channelServer.ts";

/** How often the watchdog checks the parent. `REGENT_WATCHDOG_MS` overrides it for tests. */
const WATCHDOG_MS = Number(process.env["REGENT_WATCHDOG_MS"] ?? 1_000);

const channel = makeChannelServer(process.env);
const parent = process.ppid;
let stopping = false;

const shutdown = (why: string) => {
  if (stopping) return;
  stopping = true;
  process.stderr.write(`regent channel: shutting down (${why})\n`);
  void channel
    .close()
    .catch(() => undefined)
    .finally(() => process.exit(0));
};

channel.server.onclose = () => shutdown("transport closed");
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
// A parent that died before this read its pid leaves it already adopted by init (pid 1).
// @effect-diagnostics-next-line globalTimers:off -- A plain unref'd Node timer outside any Effect runtime.
setInterval(() => {
  if (process.ppid !== parent || process.ppid === 1) shutdown("parent exited");
}, WATCHDOG_MS).unref();

const transport = new StdioServerTransport();
// Closing stdin ends the transport only once it is read; make sure an end is noticed.
process.stdin.once("end", () => shutdown("stdin ended"));
await channel.start(transport);
