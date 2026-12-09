/**
 * The Codex adapter's process entry. The Codex driver names it in the thread's
 * `mcp_servers.regent` config, run on the daemon's own Node (`src/codex/CodexDriver.ts`).
 */
import { runStdioToolServer } from "../stdioToolServer.ts";
import { makeCodexAdapterServer } from "./mcpServer.ts";

await runStdioToolServer(makeCodexAdapterServer(process.env), "codex");
