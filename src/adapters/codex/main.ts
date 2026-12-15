/**
 * The Codex adapter's process entry. The Codex driver names it in the thread's
 * `mcp_servers.regent` config, run on the daemon's own Node (`src/codex/CodexDriver.ts`).
 * It turns on Node's compile cache, then loads the server, so the cache covers every module the
 * server imports (#931). A static import would load them first.
 */
import { enableCompileCache } from "../../compileCache.ts";

enableCompileCache();
const { runStdioToolServer } = await import("../stdioToolServer.ts");
const { makeCodexAdapterServer } = await import("./mcpServer.ts");
await runStdioToolServer(makeCodexAdapterServer(process.env), "codex");
