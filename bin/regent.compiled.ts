/**
 * The entry of the executable `scripts/bun/build.ts` compiles, in place of `bin/regent.ts`. One
 * executable holds every process regent runs from its own files. Regent starts each as
 * `<runtime> <entry file> ...arguments` (`src/regentFiles.ts`), and the plugin's launchers do the
 * same through `REGENT_NODE`. So an entry's file as the first argument picks that entry, and
 * anything else is the CLI's.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs before any Effect runtime loads.
import * as NodeConsole from "node:console";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Database } from "bun:sqlite";
import { type Entry, entryFile, REGENT_ROOT } from "../src/regentFiles.ts";

// On macOS Bun loads the system's SQLite, which has the WAL-reset bug (NodeSqliteClient.ts), so
// the package ships its own. Elsewhere Bun carries SQLite, and this call does nothing.
Database.setCustomSQLite(NodePath.join(REGENT_ROOT, "lib", "libsqlite3.dylib"));

// Bun's console writes to the file descriptors itself, so a closed reader never reaches
// `process.stdout`'s "error", which ends `list --watch` (`src/cli/binMain.ts`). Node's writes to the streams.
const streams = new NodeConsole.Console(process.stdout, process.stderr);
for (const method of ["log", "info", "debug", "warn", "error"] as const) {
  console[method] = streams[method].bind(streams);
}

const PROCESSES = {
  cli: () => import("../src/cli/binMain.ts"),
  daemon: () => import("../src/daemon/main.ts"),
  claudeChannel: () => import("../src/adapters/claude/main.ts"),
  codexAdapter: () => import("../src/adapters/codex/main.ts"),
  opencodeAdapter: () => import("../src/adapters/opencode/main.ts"),
} satisfies Record<Exclude<Entry, "piExtension">, () => Promise<unknown>>;

const entryNamed = (file: string | undefined) => {
  if (file === undefined || !NodePath.isAbsolute(file) || !file.endsWith(".js")) return undefined;
  let real: string;
  try {
    real = NodeFS.realpathSync(file);
  } catch {
    return undefined;
  }
  return (Object.keys(PROCESSES) as ReadonlyArray<keyof typeof PROCESSES>).find(
    (name) => entryFile(name) === real,
  );
};

const entry = entryNamed(process.argv[2]);
// The CLI reads its arguments from index 2, as Node lays them out.
if (entry !== undefined) process.argv.splice(1, 1);
await PROCESSES[entry ?? "cli"]();
