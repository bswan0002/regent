/**
 * Node's compile cache for the CLI (#928): every attach, detach, and hook that calls `regent` starts
 * a CLI, and the cache halves a start's CPU. Copied from t3code's
 * `apps/server/src/cliCompileCache.ts` (commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md, without
 * its single-executable and AppImage cases, which regent does not ship.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Turns the cache on for the modules this process loads from now on. A failure leaves it off. */
export const enableCliCompileCache = (): void => {
  try {
    const cacheRoot =
      process.env["XDG_CACHE_HOME"] ||
      // oxlint-disable-next-line regent/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
      (process.platform === "linux" ? NodePath.join(NodeOS.homedir(), ".cache") : NodeOS.tmpdir());
    NodeModule.enableCompileCache(NodePath.join(cacheRoot, "regent", "compile-cache"));
  } catch {}
};
