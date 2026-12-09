/**
 * The checks a Thread's effort gets against its harness (#808), at creation and by `regent set`,
 * and the env an attached launch adds for it. Each harness states its own facts in its registry
 * entry (`HarnessDefinition.effort`).
 *
 * t3code checks an effort against the levels each model advertises
 * (`ClaudeAdapterV2.ts:5924-5933`, commit 73c1866). regent does not read the model catalogue, so
 * it checks against a fixed list per harness, and passes a harness with no list through.
 */
import { parseLaunchArgs } from "./roleLaunch.ts";
import type { HarnessDefinition } from "./HarnessDefinition.ts";

const orList = (words: ReadonlyArray<string>): string =>
  words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")}, or ${words.at(-1)}`;

/** Why the harness cannot run at `effort`, or undefined when it can. `from` names where it came from. */
export const effortRefusal = (
  harness: Pick<HarnessDefinition, "name" | "effort">,
  effort: string,
  from?: string,
): string | undefined => {
  const where = from === undefined ? "" : ` (${from})`;
  if (effort.trim() === "") return `The effort cannot be empty${where}.`;
  const levels = harness.effort.levels;
  if (levels === undefined || levels.includes(effort)) return undefined;
  return `The ${harness.name} harness takes effort ${orList(levels)}, not "${effort}"${where}.`;
};

/** Why a role's `[launch] args` clash with a Thread's effort: they set it too. Undefined when they don't. */
export const effortLaunchClash = (
  harness: Pick<HarnessDefinition, "name" | "effort">,
  args: ReadonlyArray<string>,
): string | undefined => {
  const parsed = parseLaunchArgs(args);
  if ("problem" in parsed) return undefined;
  const flag = parsed.flags.find(({ flag }) => harness.effort.launchFlags.includes(flag))?.flag;
  return flag === undefined
    ? undefined
    : `The role's [launch] args pass ${flag}, which sets the ${harness.name} effort too. Set the effort in one place: the role's \`effort\` key, or its [launch] args.`;
};

/** An attached launch's env: the role's, with the effort's over it (`HarnessEffort.attachEnv`). */
export const withAttachEffort = (
  harness: Pick<HarnessDefinition, "effort"> | undefined,
  effort: string | null,
  env: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> =>
  effort === null || harness?.effort.attachEnv === undefined
    ? env
    : { ...env, ...harness.effort.attachEnv(effort) };
