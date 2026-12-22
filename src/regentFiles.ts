/**
 * Where regent's own files are, in the layout this process runs from. A checkout runs its `.ts`
 * source; the built package (`vp run build:package`) keeps the checkout's layout with `.js` in
 * its place (#397). So a file found relative to the root resolves the same way in both, and the
 * extension of a file regent runs comes from here alone.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Plain path helpers, resolved once at module load.
import * as NodePath from "node:path";

/** The root regent runs from: its checkout, or its installed package. */
export const REGENT_ROOT: string = NodePath.resolve(import.meta.dirname, "..");

/** This layout's extension, read off this module's own file. */
const EXTENSION = NodePath.extname(import.meta.filename);

/** A checkout of regent's source, or the built package installed with npm. */
export type Layout = "checkout" | "package";

export const LAYOUT: Layout = EXTENSION === ".js" ? "package" : "checkout";

/**
 * The files regent runs as processes of their own or hands to a harness, from the root, without
 * an extension. They are the build's entries: the build emits these and what they import.
 */
export const ENTRIES = {
  /** The CLI, which attach's wrapper runs. */
  cli: "bin/regent",
  daemon: "src/daemon/main",
  cliWorker: "src/cli/worker",
  /** The Claude channel server, which the adapter plugin's launcher runs. */
  claudeChannel: "src/adapters/claude/main",
  /** A stdio MCP server, which Codex runs. */
  codexAdapter: "src/adapters/codex/main",
  /** A stdio MCP server, which OpenCode runs. */
  opencodeAdapter: "src/adapters/opencode/main",
  /** pi loads its default export. */
  piExtension: "src/adapters/pi/extension",
} as const;

export type Entry = keyof typeof ENTRIES;

export const ENTRY_NAMES = Object.keys(ENTRIES) as ReadonlyArray<Entry>;

/** The entry's path from the root, in this layout. */
export const entryPath = (entry: Entry): string => `${ENTRIES[entry]}${EXTENSION}`;

/** The entry's absolute path under `root`, this regent's own by default. */
export const entryFile = (entry: Entry, root: string = REGENT_ROOT): string =>
  NodePath.join(root, entryPath(entry));

/**
 * Whether a process's command line runs a regent daemon (`daemon/main` in `ENTRIES`), from either
 * layout: a checkout's CLI and an install share the default state directory, so either may stop
 * the other's daemon.
 */
export const isDaemonCommand = (command: string): boolean =>
  /\/daemon\/main\.[jt]s(\s|$)/.test(command);
