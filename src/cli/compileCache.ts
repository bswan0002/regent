/**
 * Node's compile cache for the CLI (#928). Every attach, detach, and hook that calls `regent` starts
 * a CLI process, and most of its start is compiling the same few hundred modules (and, in a
 * checkout, stripping their types). The cache keeps V8's compiled code on disk, keyed by each
 * file's contents, which halves a start's CPU. Node skips it under `NODE_DISABLE_COMPILE_CACHE`.
 *
 * Copied from t3code's `apps/server/src/cliCompileCache.ts` (commit 73c1866), MIT, see
 * THIRD_PARTY_NOTICES.md. Left out: its single-executable and AppImage cases, which regent does not
 * ship.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** The cache's directory: under `XDG_CACHE_HOME`, else `~/.cache` on Linux, else the temp directory. */
const compileCacheDir = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
  tmp: string,
): string =>
  NodePath.join(
    env["XDG_CACHE_HOME"] || (platform === "linux" ? NodePath.join(home, ".cache") : tmp),
    "regent",
    "compile-cache",
  );

/** Turns the cache on for the modules this process loads from now on. A failure leaves it off. */
export const enableCliCompileCache = (): void => {
  try {
    NodeModule.enableCompileCache(
      // oxlint-disable-next-line regent/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
      compileCacheDir(process.env, process.platform, NodeOS.homedir(), NodeOS.tmpdir()),
    );
  } catch {}
};
