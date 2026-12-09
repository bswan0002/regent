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

/** A pi settings file's JSON object, or undefined when pi would find none there. */
const readSettings = (file: string): Readonly<Record<string, unknown>> | undefined => {
  try {
    const value: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return typeof value === "object" && value !== null
      ? (value as Readonly<Record<string, unknown>>)
      : undefined;
  } catch {
    return undefined;
  }
};

/** A settings file's string at `path`, if it sets one. */
const settingsString = (file: string, ...path: ReadonlyArray<string>): string | undefined => {
  let value: unknown = readSettings(file);
  for (const key of path) {
    value =
      typeof value === "object" && value !== null
        ? (value as Readonly<Record<string, unknown>>)[key]
        : undefined;
  }
  return typeof value === "string" ? value : undefined;
};

/** The launch facts pi resolves its directories from. */
type PiLaunchPlace = Pick<NewSessionSpec, "cwd" | "env" | "launchArgs">;

const homeOf = (input: PiLaunchPlace) => input.env["HOME"] || NodeOS.homedir();

/** pi's agent directory for this launch, which holds its global `settings.json`. */
const piAgentDir = (input: PiLaunchPlace): string => {
  const home = homeOf(input);
  return resolvePath(
    flagValue(input.launchArgs, "--agent-dir") ??
      (input.env["PI_CODING_AGENT_DIR"] || NodePath.join(home, ".pi", "agent")),
    input.cwd,
    home,
  );
};

/** pi's settings files for this launch, project first, as pi's deep merge ranks them. */
const settingsFiles = (input: PiLaunchPlace) => [
  NodePath.join(input.cwd, ".pi", "settings.json"),
  NodePath.join(piAgentDir(input), "settings.json"),
];

/**
 * The thinking level pi gives a new session on `model` (`provider/id`), which is the level a
 * cleared effort returns a running pi to (#808): the model's `modelThinkingLevels` entry, then
 * `defaultThinkingLevel`, then pi's `medium` (pi 1.8 `dist/core/sdk.js` `createAgentSession`,
 * `dist/core/defaults.js`). pi clamps it to what the model supports. Deviation: like the session
 * directory above, it reads project settings without asking whether pi trusts the project.
 */
export const piDefaultThinking = (input: PiLaunchPlace, model: string | undefined): string => {
  const files = settingsFiles(input);
  const first = (...path: ReadonlyArray<string>) =>
    files.map((file) => settingsString(file, ...path)).find((value) => value !== undefined);
  return (
    (model === undefined ? undefined : first("modelThinkingLevels", model)) ??
    first("defaultThinkingLevel") ??
    "medium"
  );
};

/** Where pi keeps a new session for this launch. */
const piSessionDir = (input: NewSessionSpec): string => {
  const resolve = (path: string) => resolvePath(path, input.cwd, homeOf(input));
  const flagDir = flagValue(input.launchArgs, "--session-dir");
  if (flagDir !== undefined) return resolve(flagDir);
  const envDir = input.env["PI_CODING_AGENT_SESSION_DIR"];
  if (envDir) return resolve(envDir);
  const settingsDir = settingsFiles(input)
    .map((file) => settingsString(file, "sessionDir"))
    .find((dir) => dir !== undefined);
  if (settingsDir) return resolve(settingsDir);
  const cwd = NodePath.resolve(input.cwd);
  const safe = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return NodePath.join(piAgentDir(input), "sessions", safe);
};

/** The file a pi Thread born in its TUI starts its session in. */
export const newPiSessionFile = (input: NewSessionSpec): string =>
  NodePath.join(
    piSessionDir(input),
    `${DateTime.formatIso(DateTime.makeUnsafe(input.at)).replace(/[:.]/g, "-")}_${input.id}.jsonl`,
  );
