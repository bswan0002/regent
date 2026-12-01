/**
 * A Role's `[launch]` table (#44, "Roles"; #64): extra command-line arguments and environment
 * for the Harness processes a Thread runs. Each Harness's registry entry builds its Schema from
 * `makeRoleLaunch`, naming the flags regent owns on its launches, and its Driver maps the args
 * onto each launch.
 *
 * The reserved-flag check follows t3code's `resolvePiLaunchArgs`
 * (`packages/provider-pi/src/server/mcpInjection.ts:85-160`, commit 73c1866): a reserved flag
 * is refused in its bare and `--flag=value` forms, and so is a positional argument, which would
 * read as a prompt. Deviations:
 * - The check runs when the Role is validated, so a bad Role is disabled with its file and key,
 *   instead of failing a launch.
 * - Args are a TOML array, so there is no tokenizer.
 * - A flag's value is the next token that does not start with `-`, without t3code's list of pi
 *   flags that take values: a flag regent does not know may take one.
 * - Environment variables named `REGENT_*` are refused: the Adapter reads regent's own.
 */
import * as Schema from "effect/Schema";

export interface RoleLaunchRules {
  /** The Harness, for messages. */
  readonly harness: string;
  /** Flags regent sets itself, or that would take the process out of regent's hands. */
  readonly reserved: ReadonlyArray<string>;
  /**
   * Why a flag cannot be used, for flags that collide with nothing but that one of the
   * Harness's launches cannot carry (the Agent SDK). `repeated`: an earlier arg set it too.
   */
  readonly unsupported?: (flag: string, repeated: boolean) => string | undefined;
}

/** A Role's `[launch]` table as a launch reads it. */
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
      return { problem: `"--" ends the flags; regent passes no positional arguments.` };
    }
    const flag = flagOf(token);
    if (flag === undefined) {
      return {
        problem: `"${token}" is not a flag or a flag's value. regent passes no positional arguments; give each value its own flag.`,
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
      return `"${flag}" is set by regent on ${rules.harness} launches, so a Role cannot set it.`;
    }
    const unsupported = rules.unsupported?.(flag, seen.has(flag));
    if (unsupported !== undefined) return unsupported;
    seen.add(flag);
  }
  return undefined;
};

const REGENT_VARIABLE = /^REGENT_/;

/** The Schema of a Role's `[launch]` table for one Harness (`HarnessDefinition.roleLaunch`). */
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
            : `"${name}" is one of regent's own variables, which it sets on every launch.`;
        }),
      ),
    ),
  });

const StoredLaunch = Schema.Struct({
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const decodeStoredLaunch = Schema.decodeUnknownOption(StoredLaunch);

/**
 * A Thread's stored `[launch]` table as its launches apply it. It was checked against the
 * Harness when the Thread was created; one that no longer decodes applies nothing.
 */
export const roleLaunchSettings = (stored: unknown): RoleLaunchSettings => {
  if (stored === null || stored === undefined) return NO_ROLE_LAUNCH;
  const decoded = decodeStoredLaunch(typeof stored === "string" ? safeJson(stored) : stored);
  if (decoded._tag === "None") return NO_ROLE_LAUNCH;
  return { args: decoded.value.args ?? [], env: decoded.value.env ?? {} };
};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
