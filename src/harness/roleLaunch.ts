/**
 * A role's `[launch]` table (#44, "roles"; #64): extra command-line arguments and environment
 * for the harness processes a Thread runs. Each harness's registry entry builds its Schema from
 * `makeRoleLaunch`, naming the flags regent owns on its launches, and its driver maps the args
 * onto each launch.
 *
 * The reserved-flag check follows t3code's `resolvePiLaunchArgs`
 * (`packages/provider-pi/src/server/mcpInjection.ts:85-160`, commit 73c1866): a reserved flag
 * is refused in its bare and `--flag=value` forms, and so is a positional argument, which would
 * read as a prompt. Deviations:
 * - The check runs when the role is validated, so a bad role is disabled with its file and key,
 *   instead of failing a launch.
 * - Args are a TOML array, so there is no tokenizer.
 * - A flag's value is the next token that does not start with `-`, without t3code's list of pi
 *   flags that take values: a flag regent does not know may take one. The cost: a positional
 *   after a flag that takes no value (`--offline "do X"`) passes as its value, and a value that
 *   starts with `-` must be written `--flag=value`.
 * - Environment variables named `REGENT_*` are refused: the adapter reads regent's own.
 */
import * as Schema from "effect/Schema";
import type { HarnessName } from "./HarnessDefinition.ts";

export interface RoleLaunchRules {
  /** The harness, for messages. */
  readonly harness: HarnessName;
  /** Flags regent sets itself, or that would take the process out of regent's hands. */
  readonly reserved: ReadonlyArray<string>;
  /**
   * Why a flag cannot be used, for flags that collide with nothing but that one of the
   * harness's launches cannot carry (the Agent SDK).
   */
  readonly unsupported?: (flag: string) => string | undefined;
  /**
   * Set: only these flags may be given more than once (the Agent SDK takes most flags as a
   * map). Unset: any flag may repeat.
   */
  readonly repeatable?: ReadonlyArray<string>;
}

/** A role's `[launch]` table as a launch reads it. */
export interface RoleLaunchSettings {
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

const NO_ROLE_LAUNCH: RoleLaunchSettings = { args: [], env: {} };

/** The flag a token names: `--flag=value` names `--flag`. Undefined for a value or positional. */
const flagOf = (token: string): string | undefined => {
  if (!token.startsWith("-") || token === "-") return undefined;
  const equals = token.indexOf("=");
  return equals === -1 ? token : token.slice(0, equals);
};

/**
 * The args as flags, each with its value: `--flag=value`, `--flag value`, or a bare `--flag`
 * (null). Fails on a positional, which follows no flag.
 */
export const parseLaunchArgs = (
  args: ReadonlyArray<string>,
):
  | {
      readonly flags: ReadonlyArray<{ readonly flag: string; readonly value: string | null }>;
    }
  | { readonly problem: string } => {
  const flags: Array<{ readonly flag: string; readonly value: string | null }> = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === "--") {
      return { problem: `"--" ends the flags; Regent passes no positional arguments.` };
    }
    const flag = flagOf(token);
    if (flag === undefined) {
      return {
        problem: `"${token}" is not a flag or a flag's value. Regent passes no positional arguments; give each value its own flag.`,
      };
    }
    if (flag !== token) {
      flags.push({ flag, value: token.slice(flag.length + 1) });
      continue;
    }
    const next = args[index + 1];
    if (next !== undefined && flagOf(next) === undefined && next !== "--") {
      flags.push({ flag, value: next });
      index++;
    } else {
      flags.push({ flag, value: null });
    }
  }
  return { flags };
};

/** Why the args cannot be used, naming the flag; undefined when they can. */
const launchArgsProblem = (
  args: ReadonlyArray<string>,
  rules: RoleLaunchRules,
): string | undefined => {
  const parsed = parseLaunchArgs(args);
  if ("problem" in parsed) return parsed.problem;
  const seen = new Set<string>();
  for (const { flag } of parsed.flags) {
    if (rules.reserved.includes(flag)) {
      return `"${flag}" is set by Regent on ${rules.harness} launches, so a role cannot set it.`;
    }
    const unsupported = rules.unsupported?.(flag);
    if (unsupported !== undefined) return unsupported;
    if (seen.has(flag) && rules.repeatable !== undefined && !rules.repeatable.includes(flag)) {
      return `"${flag}" is set twice. ${rules.harness} launches take it once.`;
    }
    seen.add(flag);
  }
  return undefined;
};

const REGENT_VARIABLE = /^REGENT_/;

/** The Schema of a role's `[launch]` table for one harness (`HarnessDefinition.roleLaunch`). */
export const makeRoleLaunch = (rules: RoleLaunchRules) =>
  Schema.Struct({
    args: Schema.optionalKey(
      Schema.Array(Schema.String).check(
        Schema.makeFilter((args: ReadonlyArray<string>) => launchArgsProblem(args, rules) ?? true),
      ),
    ),
    env: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.String).check(
        Schema.makeFilter((env: Readonly<Record<string, string>>) => {
          const name = Object.keys(env).find((key) => REGENT_VARIABLE.test(key));
          return name === undefined
            ? true
            : `"${name}" is one of Regent's own variables, which it sets on every launch.`;
        }),
      ),
    ),
  });

const StoredLaunch = Schema.Struct({
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const decodeStoredLaunch = Schema.decodeUnknownOption(Schema.fromJsonString(StoredLaunch));
const decodeLaunchTable = Schema.decodeUnknownOption(StoredLaunch);

/** A role's `[launch]` table's env, or undefined when it is not a table of strings. */
export const launchTableEnv = (launch: unknown): Readonly<Record<string, string>> | undefined => {
  const decoded = decodeLaunchTable(launch);
  return decoded._tag === "None" ? undefined : (decoded.value.env ?? {});
};

/**
 * A Thread's stored `[launch]` table (the `threads.launch` JSON) as its launches apply it. It
 * was checked against the harness when the Thread was created, so only its shape is decoded
 * here; one that no longer decodes applies nothing.
 */
export const roleLaunchSettings = (stored: string | null): RoleLaunchSettings => {
  if (stored === null) return NO_ROLE_LAUNCH;
  const decoded = decodeStoredLaunch(stored);
  if (decoded._tag === "None") return NO_ROLE_LAUNCH;
  return { args: decoded.value.args ?? [], env: decoded.value.env ?? {} };
};
