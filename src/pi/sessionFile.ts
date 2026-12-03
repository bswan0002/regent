/**
 * The session file of a pi Thread born in its TUI (#215): `pi --session <file>` on a file that
 * does not exist starts a new session there. regent names the file where pi 1.7 would put a new
 * one (`@earendil-works/pi-coding-agent`: `dist/main.js` `createSessionManager` and the
 * `sessionDir` lookup above it; `dist/core/session-manager.js` `getDefaultSessionDirPath`,
 * `newSession`), so `pi -r` lists it; a wrong guess costs only that. Deviation: `--session-id`
 * cannot go with `--session`, so pi's header id differs from the file name's, which is regent's.
 * t3code has no counterpart: its pi sessions are always born in RPC mode.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads pi's settings synchronously, once per birth, and does path arithmetic on pi's layout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import type { NewSessionSpec } from "../harness/HarnessDefinition.ts";

/** The value of a flag that takes one (`--flag value`), its last occurrence winning, as pi's parser. */
export const flagValue = (args: ReadonlyArray<string>, flag: string): string | undefined => {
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

/** A settings file's `sessionDir`, if it sets one pi could read. An empty one clears it. */
const settingsSessionDir = (file: string): string | undefined => {
  try {
    const text = NodeFS.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const dir = (JSON.parse(text) as { readonly sessionDir?: unknown } | null)?.sessionDir;
    return typeof dir === "string" ? dir : undefined;
  } catch {
    return undefined;
  }
};

/** Where pi keeps a new session for this launch. */
const piSessionDir = (input: NewSessionSpec): string => {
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
  if (settingsDir) return resolve(settingsDir);
  const cwd = NodePath.resolve(input.cwd);
  const safe = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return NodePath.join(agentDir, "sessions", safe);
};

/** The file a pi Thread born in its TUI starts its session in. */
export const newPiSessionFile = (input: NewSessionSpec): string =>
  NodePath.join(
    piSessionDir(input),
    `${DateTime.formatIso(DateTime.makeUnsafe(input.at)).replace(/[:.]/g, "-")}_${input.id}.jsonl`,
  );
