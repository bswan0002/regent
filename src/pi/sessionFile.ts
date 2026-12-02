/**
 * The session file of a pi Thread born in its TUI (#215). `pi --session <file>` on a file that
 * does not exist starts a new session there, so regent names the file before the TUI starts, as
 * it names a Claude session's id (`--session-id`). It names the file pi would make for the same
 * launch, so `pi -r` lists it and `/new` starts beside it.
 *
 * Follows pi 1.7's own choice (`@earendil-works/pi-coding-agent`, `dist/main.js`
 * `createSessionManager` and the `sessionDir` precedence above it; `dist/core/session-manager.js`
 * `getDefaultSessionDirPath` and `newSession`): the directory is `--session-dir`, then
 * `PI_CODING_AGENT_SESSION_DIR`, then the `sessionDir` setting (the project's `.pi/settings.json`
 * over the agent directory's), then `<agent dir>/sessions/--<cwd>--`, where the agent directory is
 * `--agent-dir`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`. The file is
 * `<ISO time with : and . as ->_<id>.jsonl`. Deviation: pi writes its own id in the session
 * header, since `--session-id` cannot go with `--session`, so the file name's id is regent's.
 * t3code has no counterpart: its pi sessions are always born in RPC mode.
 *
 * A wrong guess costs only discovery: pi opens and resumes the file wherever it is.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads pi's settings synchronously, once per birth, and does path arithmetic on pi's layout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";

export interface NewPiSession {
  /** regent's id for the session, in the file's name. */
  readonly id: string;
  /** When the session is made, in epoch milliseconds, for the file's name. */
  readonly at: number;
  readonly cwd: string;
  /** The TUI's env: the Role's `[launch] env` over the Daemon's. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The Role's `[launch] args` (#64). */
  readonly launchArgs: ReadonlyArray<string>;
}

/** The value of a flag that takes one (`--flag value`), its last occurrence winning, as pi's parser. */
const flagValue = (args: ReadonlyArray<string>, flag: string): string | undefined => {
  let value: string | undefined;
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "--") break;
    if (args[i] === flag) value = args[++i];
  }
  return value;
};

/** A path as pi resolves a configured one: `~` expanded, relative to the cwd. */
const resolvePath = (path: string, cwd: string, home: string) =>
  NodePath.resolve(
    cwd,
    path === "~" ? home : path.startsWith("~/") ? NodePath.join(home, path.slice(2)) : path,
  );

/** A settings file's `sessionDir`, if it has one pi could read. */
const settingsSessionDir = (file: string): string | undefined => {
  try {
    const settings: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    const dir = (settings as { readonly sessionDir?: unknown } | null)?.sessionDir;
    return typeof dir === "string" && dir.length > 0 ? dir : undefined;
  } catch {
    return undefined;
  }
};

/** Where pi keeps a new session for this launch. */
const piSessionDir = (input: NewPiSession): string => {
  const home = input.env["HOME"] || NodeOS.homedir();
  const resolve = (path: string) => resolvePath(path, input.cwd, home);
  const flagDir = flagValue(input.launchArgs, "--session-dir");
  if (flagDir !== undefined) return resolve(flagDir);
  const envDir = input.env["PI_CODING_AGENT_SESSION_DIR"];
  if (envDir) return resolve(envDir);
  const agentDir = resolve(
    flagValue(input.launchArgs, "--agent-dir") ??
      (input.env["PI_CODING_AGENT_DIR"] || NodePath.join(home, ".pi", "agent")),
  );
  const settingsDir =
    settingsSessionDir(NodePath.join(input.cwd, ".pi", "settings.json")) ??
    settingsSessionDir(NodePath.join(agentDir, "settings.json"));
  if (settingsDir !== undefined) return resolve(settingsDir);
  const cwd = NodePath.resolve(input.cwd);
  const safe = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return NodePath.join(agentDir, "sessions", safe);
};

/** The file a pi Thread born in its TUI starts its session in. */
export const newPiSessionFile = (input: NewPiSession): string =>
  NodePath.join(
    piSessionDir(input),
    `${DateTime.formatIso(DateTime.makeUnsafe(input.at)).replace(/[:.]/g, "-")}_${input.id}.jsonl`,
  );
