/**
 * Where regent's own files are (#397). A checkout finds its `.ts` source; the built package's
 * layout is checked by `scripts/smoke-package.sh`, which CI runs on the installed tarball.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Checks that the entries exist on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  ENTRIES,
  entryFile,
  entryPath,
  ENTRY_NAMES,
  isDaemonCommand,
  LAYOUT,
  REGENT_ROOT,
} from "../src/regentFiles.ts";

describe("regentFiles", () => {
  it("finds each entry's source in a checkout", () => {
    expect(REGENT_ROOT).toBe(NodePath.resolve(import.meta.dirname, ".."));
    expect(LAYOUT).toBe("checkout");
    for (const entry of ENTRY_NAMES) {
      expect(entryPath(entry)).toBe(`${ENTRIES[entry]}.ts`);
      expect(NodeFS.existsSync(entryFile(entry))).toBe(true);
    }
    expect(entryFile("daemon", "/elsewhere")).toBe("/elsewhere/src/daemon/main.ts");
  });

  it("knows a Daemon from either layout, and nothing else", () => {
    expect(isDaemonCommand("/usr/bin/node /Users/me/regent/src/daemon/main.ts\n")).toBe(true);
    expect(isDaemonCommand("node /opt/npm/lib/node_modules/regent/src/daemon/main.js --flag")).toBe(
      true,
    );
    expect(isDaemonCommand("node /Users/me/regent/bin/regent.ts daemon status")).toBe(false);
    expect(isDaemonCommand("node /Users/me/regent/src/daemon/main.tsx")).toBe(false);
  });
});
