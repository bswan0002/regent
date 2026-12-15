#!/usr/bin/env node
/**
 * The `regent` executable. It turns on Node's compile cache, then loads the CLI, so the cache
 * covers every module the CLI imports (#928). A static import would load them first.
 */
import { enableCliCompileCache } from "../src/cli/compileCache.ts";

enableCliCompileCache();
await import("../src/cli/binMain.ts");
