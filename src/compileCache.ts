/**
 * Node's compile cache for regent's short-lived processes: the CLI (#928), which every attach,
 * detach, and hook starts, and the Codex and OpenCode adapters (#931), which every harness launch
 * starts. The cache halves a start's CPU. Copied from t3code's `apps/server/src/cliCompileCache.ts`
 * (commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md, without its single-executable and AppImage
 * cases, which regent does not ship.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs before any Effect runtime loads.
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * The variables that decide where the cache lives and whether it is on. A harness that starts an
 * adapter with an env of its own choosing (Codex passes its MCP servers only a few variables) must
 * be given these, or the adapter's cache would not follow the CLI's.
 */
export const COMPILE_CACHE_VARIABLES: ReadonlyArray<string> = [
  "XDG_CACHE_HOME",
  "TMPDIR",
  "NODE_DISABLE_COMPILE_CACHE",
];

/**
 * Turns the cache on for the modules this process loads from now on, under
 * `$XDG_CACHE_HOME/regent/compile-cache` (`~/.cache` on Linux, else the temp directory).
 * `NODE_DISABLE_COMPILE_CACHE` turns it off. A failure leaves it off.
 */
export const enableCompileCache = (): void => {
  // V8's cache. Bun has its own transpiler cache, and a compiled regent has nothing to compile.
  if (process.versions["bun"] !== undefined) return;
  try {
    const cacheRoot =
      process.env["XDG_CACHE_HOME"] ||
      // oxlint-disable-next-line regent/no-global-process-runtime -- Runs before any Effect runtime loads.
      (process.platform === "linux" ? NodePath.join(NodeOS.homedir(), ".cache") : NodeOS.tmpdir());
    NodeModule.enableCompileCache(NodePath.join(cacheRoot, "regent", "compile-cache"));
  } catch {}
};
