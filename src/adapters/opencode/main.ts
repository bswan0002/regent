/**
 * The OpenCode adapter's process entry. The OpenCode driver names it in its server's
 * `mcp.servers.regent` config, run on the daemon's own Node (`src/opencode/OpenCodeDriver.ts`).
 * It turns on Node's compile cache, then loads the server, so the cache covers every module the
 * server imports (#931). A static import would load them first.
 */
import { enableCompileCache } from "../../compileCache.ts";

enableCompileCache();
const { runStdioToolServer } = await import("../stdioToolServer.ts");
const { makeOpenCodeAdapterServer } = await import("./mcpServer.ts");
await runStdioToolServer(makeOpenCodeAdapterServer(process.env), "opencode");
