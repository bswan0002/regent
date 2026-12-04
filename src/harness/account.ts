/**
 * Account keys (#418, GLOSSARY "account"): which credentials a Thread's turns bill to, as each
 * harness's registry entry derives them from a launch. Two Threads with one key share a usage
 * limit, so a limit on one pauses both.
 *
 * Paths are normalized: `~` expanded, made absolute, and symlinks resolved where they exist, so
 * two spellings of one directory are one account. Known gap, accepted in #418: an API-key role
 * that shares a subscription's config directory shares its account.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Path arithmetic, and a synchronous realpath of a config directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** What an account key is derived from: the env and args a Thread's launch gets, and its model. */
export interface AccountLaunch {
  /** The launch env: the role's `[launch] env` over the daemon's. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The role's `[launch] args`. */
  readonly launchArgs: ReadonlyArray<string>;
  /** The model the Thread runs: named for it, or the one its harness last reported. */
  readonly model: string | null;
}

/** A configured directory as an account names it. */
export const normalizeDirectory = (path: string, env: AccountLaunch["env"]): string => {
  const home = env["HOME"] || NodeOS.homedir();
  const expanded =
    path === "~" ? home : path.startsWith("~/") ? NodePath.join(home, path.slice(2)) : path;
  const absolute = NodePath.resolve(home, expanded);
  try {
    return NodeFS.realpathSync(absolute);
  } catch {
    return absolute;
  }
};

/**
 * The account of a harness whose login lives in one config directory, named by `variable` and
 * otherwise `defaultDir` under the home directory (Claude's `CLAUDE_CONFIG_DIR`, Codex's
 * `CODEX_HOME`).
 */
export const configDirAccount =
  (harness: string, variable: string, defaultDir: string) =>
  (launch: AccountLaunch): string =>
    `${harness}:${normalizeDirectory(launch.env[variable] || `~/${defaultDir}`, launch.env)}`;
