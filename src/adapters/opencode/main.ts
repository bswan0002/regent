/**
 * The OpenCode adapter's process entry. The OpenCode driver names it in its server's
 * `mcp.servers.regent` config, run on the daemon's own Node (`src/opencode/OpenCodeDriver.ts`).
 */
import { runStdioToolServer } from "../stdioToolServer.ts";
import { makeOpenCodeAdapterServer } from "./mcpServer.ts";

await runStdioToolServer(makeOpenCodeAdapterServer(process.env), "opencode");
