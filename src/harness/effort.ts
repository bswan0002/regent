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

/**
 * Why a Thread cannot run at `effort` on `harness`, or undefined when it can: an empty effort, a
 * level the harness does not take, or role `[launch] args` that set the effort too. `from` names
 * where the effort came from. An unknown harness gets only the empty check.
 */
export const effortProblem = (
  harness: Pick<HarnessDefinition, "name" | "effort"> | undefined,
  effort: string,
  launchArgs: ReadonlyArray<string>,
  from?: string,
): string | undefined => {
  const where = from === undefined ? "" : ` (${from})`;
  if (effort.trim() === "") return `The effort cannot be empty${where}.`;
  if (harness === undefined) return undefined;
  const levels = harness.effort.levels;
  if (levels !== undefined && !levels.includes(effort)) {
    return `The ${harness.name} harness takes effort ${orList(levels)}, not "${effort}"${where}.`;
  }
  const parsed = parseLaunchArgs(launchArgs);
  if ("problem" in parsed) return undefined;
  const flag = parsed.flags.find(({ flag }) => harness.effort.launchFlags.includes(flag))?.flag;
  return flag === undefined
    ? undefined
    : `The role's [launch] args pass ${flag}, which sets the ${harness.name} effort too. Set the effort in one place: the role's \`effort\` key, or its [launch] args.`;
};

/** The levels each harness takes, for help text: `claude takes low, ...; codex takes any level its model has`. */
export const effortLevelsHelp = (
  harnesses: ReadonlyArray<Pick<HarnessDefinition, "name" | "effort">>,
): string =>
  harnesses
    .map(
      ({ name, effort }) =>
        `${name} takes ${effort.levels === undefined ? "any level its model has" : orList(effort.levels)}`,
    )
    .join("; ");

/** An attached launch's env: the role's, with the effort's over it (`HarnessEffort.attachEnv`). */
export const withAttachEffort = (
  harness: Pick<HarnessDefinition, "effort"> | undefined,
  effort: string | null,
  env: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> =>
  effort === null || harness?.effort.attachEnv === undefined
    ? env
    : { ...env, ...harness.effort.attachEnv(effort) };
