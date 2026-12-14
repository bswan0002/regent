/**
 * Changes one `[tui]` key of the user's `config.toml` and leaves the rest as they wrote it.
 *
 * Follows Worktrunk's `ConfigEdit` (`src/config/user/persistence.rs`): the value is written at its
 * key path, in whichever form the file has the table. Node has no counterpart of `toml_edit`, so
 * toml-eslint-parser says where each key is and the text between stays untouched. Deviation: a
 * change is also refused when the file holds another value than the one the user was shown.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Config is read and written synchronously by plain functions, outside Effect.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Toml from "smol-toml";
import { type AST, parseTOML } from "toml-eslint-parser";
import {
  formatProblem,
  loadSettings,
  parseSettings,
  settingsFile,
  type TuiSettings,
} from "./Config.ts";

/** The keys of `[tui]` that the TUI changes itself. */
export type TuiPreferences = Pick<TuiSettings, "open" | "click" | "hints">;
export type TuiPreferenceKey = keyof TuiPreferences;

export interface SavedPreference {
  /** Why nothing was saved, or null. */
  readonly problem: string | null;
  /** What the file says now, or null when it cannot be read. */
  readonly settings: TuiSettings | null;
}

const TABLE = "tui";

const lineEnd = (text: string, from: number) => {
  const at = text.indexOf("\n", from);
  return at < 0 ? text.length : at + 1;
};

const keyPath = (entry: AST.TOMLKeyValue) =>
  entry.key.keys.map((key) => (key.type === "TOMLBare" ? key.name : key.value));

const isPath = (path: ReadonlyArray<unknown>, ...wanted: ReadonlyArray<string>) =>
  path.length === wanted.length && path.every((key, at) => key === wanted[at]);

/** Adds an entry to `{ … }`. */
const intoInline = (text: string, table: AST.TOMLInlineTable, entry: string) => {
  const last = table.body.at(-1);
  const at = last ? last.range[1] : table.range[0] + 1;
  return text.slice(0, at) + (last ? `, ${entry}` : ` ${entry} `) + text.slice(at);
};

/** The comma after `from`, past any spaces, line ends and comments, or null. */
const commaAfter = (text: string, from: number) => {
  const at = from + /^(?:\s|#[^\n]*\n)*/.exec(text.slice(from))![0].length;
  return text[at] === "," ? at : null;
};

/** Takes an entry and one comma beside it out of `{ … }`, and leaves the comments. */
const outOfInline = (text: string, table: AST.TOMLInlineTable, entry: AST.TOMLKeyValue) => {
  const [start, end] = entry.range;
  const after = commaAfter(text, end);
  if (after !== null)
    return (
      text.slice(0, start) + text.slice(end, after) + text.slice(after + 1).replace(/^[ \t]+/, "")
    );
  const before = table.body[table.body.indexOf(entry) - 1];
  const comma = before ? commaAfter(text, before.range[1]) : null;
  if (comma === null) return text.slice(0, start) + text.slice(end);
  return (
    text.slice(0, comma) + text.slice(comma + 1, start).replace(/[ \t]+$/, "") + text.slice(end)
  );
};

/** Takes an entry out of its line, whose comment stays. */
const outOfLine = (text: string, entry: AST.TOMLKeyValue) => {
  const end = lineEnd(text, entry.range[1]);
  const rest = text.slice(entry.range[1], end);
  const from = text.lastIndexOf("\n", entry.range[0] - 1) + 1;
  return rest.trim() === ""
    ? text.slice(0, from) + text.slice(end)
    : text.slice(0, entry.range[0]) + rest.trimStart() + text.slice(end);
};

/** Adds a line after the one that holds `at`. */
const afterLine = (text: string, at: number, line: string, eol: string) => {
  const end = lineEnd(text, at);
  const before = text.slice(0, end);
  return before + (before.endsWith("\n") ? "" : eol) + line + eol + text.slice(end);
};

/** `text` with `tui.<key>` set to `value`, or without the key when that is undefined. */
const withKey = (text: string, key: string, value: string | boolean | undefined) => {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const written = value === undefined ? "" : JSON.stringify(value);
  const entry = `${key} = ${written}`;
  const top = parseTOML(text, { tomlVersion: "latest" }).body[0];
  const table = top.body.find(
    (node): node is AST.TOMLTable =>
      node.type === "TOMLTable" && node.kind === "standard" && isPath(node.resolvedKey, TABLE),
  );
  const entries = top.body.filter((node) => node.type === "TOMLKeyValue");
  const inline = entries.find((node) => isPath(keyPath(node), TABLE))?.value;
  const dotted = entries.filter((node) => keyPath(node)[0] === TABLE);

  const within = inline?.type === "TOMLInlineTable" ? inline : undefined;
  const found =
    (within ?? table)?.body.find((node) => isPath(keyPath(node), key)) ??
    dotted.find((node) => isPath(keyPath(node), TABLE, key));
  if (found && value !== undefined)
    return text.slice(0, found.value.range[0]) + written + text.slice(found.value.range[1]);
  if (found) return within ? outOfInline(text, within, found) : outOfLine(text, found);
  if (value === undefined) return text;
  if (within) return intoInline(text, within, entry);
  if (table) return afterLine(text, (table.body.at(-1) ?? table.key).range[1], entry, eol);
  const last = dotted.at(-1);
  if (last) return afterLine(text, last.range[1], `${TABLE}.${entry}`, eol);
  const gap = text === "" ? "" : text.endsWith("\n") ? eol : eol + eol;
  return `${text}${gap}[${TABLE}]${eol}${entry}${eol}`;
};

/** What a file says beside `tui.<key>`. */
const besides = (text: string, key: string) => {
  const { [TABLE]: table, ...others } = Toml.parse(text);
  const { [key]: _changed, ...rest } = (table ?? {}) as Record<string, unknown>;
  return { others, rest };
};

/** The first line of an error, with the file it is about when that is the system's. */
const reasonOf = (error: unknown) => {
  const reason = error instanceof Error ? error.message.split("\n")[0]! : String(error);
  return error instanceof Error && "errno" in error ? `config.toml: ${reason}` : reason;
};

/** The file to write: what a link points at, so that the link stays. */
const targetOf = (file: string) => {
  if (!NodeFS.lstatSync(file, { throwIfNoEntry: false })) {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    return file;
  }
  const path = NodeFS.realpathSync(file);
  // A rename would replace a file that its owner made read-only.
  NodeFS.accessSync(path, NodeFS.constants.W_OK);
  return path;
};

const textOf = (path: string) =>
  NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : null;

/**
 * Replaces the file's text, whole or not at all. The new text is written to a file beside it that
 * only one save can make, as git's `index.lock`, so no other save reads or writes meanwhile.
 */
const rewrite = (file: string, change: (text: string) => string) => {
  const path = targetOf(file);
  const lock = `${path}.lock`;
  let staged: number;
  try {
    staged = NodeFS.openSync(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`Another save holds config.toml. If none is running, delete ${lock}.`, {
      cause: error,
    });
  }
  let left = true;
  try {
    const was = textOf(path);
    const text = change(was ?? "");
    if (text === was) return;
    NodeFS.writeFileSync(staged, text);
    if (was !== null) NodeFS.fchmodSync(staged, NodeFS.statSync(path).mode);
    NodeFS.fsyncSync(staged);
    // An editor takes no lock.
    if (textOf(path) !== was) throw new Error("config.toml changed meanwhile. Try again.");
    NodeFS.renameSync(lock, path);
    left = false;
  } finally {
    NodeFS.closeSync(staged);
    if (left) NodeFS.rmSync(lock);
  }
};

/**
 * Saves one preference. `shown` is the value the user changed it from: when the file says
 * otherwise by now, that stays and is reported, rather than being overwritten unseen.
 */
export const savePreference = <K extends TuiPreferenceKey>(
  configDir: string,
  key: K,
  shown: TuiPreferences[K],
  next: TuiPreferences[K],
): SavedPreference => {
  const parsed = (text: string) => {
    const settings = parseSettings(configDir, text);
    if ("problem" in settings) throw new Error(formatProblem({ ...settings, file: "config.toml" }));
    return settings.tui;
  };
  let problem: string | null = null;
  try {
    rewrite(settingsFile(configDir), (text) => {
      if (parsed(text)[key] !== shown)
        throw new Error("config.toml has another value by now, shown here.");
      const changed = withKey(text, key, next);
      if (
        parsed(changed)[key] !== next ||
        !NodeUtil.isDeepStrictEqual(besides(text, key), besides(changed, key))
      )
        throw new Error(`Change ${TABLE}.${key} in config.toml yourself.`);
      return changed;
    });
  } catch (error) {
    problem = `Not saved. ${reasonOf(error)}`;
  }
  const now = loadSettings(configDir);
  return { problem, settings: "problem" in now ? null : now.tui };
};
