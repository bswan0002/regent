#!/usr/bin/env -S perl -MCwd -e require(Cwd::abs_path(shift).q{.pl}) --
/**
 * The `regent` executable. It turns on Node's compile cache, then loads the CLI, so the cache
 * covers every module the CLI imports (#928). A static import would load them first.
 */
import { enableCompileCache } from "../src/compileCache.ts";

enableCompileCache();
await import("../src/cli/binMain.ts");
