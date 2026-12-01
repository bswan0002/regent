/**
 * Thread and Project vocabulary shared by config, the Threads module, and the CLI: the
 * Harness and Permission mode schemas, Thread name rules, and "did you mean" suggestions.
 *
 * t3code's counterparts are its provider instance ids (`packages/contracts/src/providerInstance.ts`)
 * and `RuntimeMode` (`packages/contracts/src/providerPolicy.ts:25-32`, commit 73c1866).
 * Deviations: regent has exactly two Harnesses, so a closed literal set replaces t3code's
 * configurable providers; and a Permission mode is Claude Code's own mode, passed through
 * unchanged, where t3code maps four provider-neutral modes. The default is `manual`, not
 * t3code's `full-access`, because #1 has Headless Threads ask Ben through Approvals. t3code
 * has no Thread names, so the name rules and suggestions follow #1's "Thread record".
 */
import * as Schema from "effect/Schema";

export const Harness = Schema.Literals(["claude", "pi"]);
export type Harness = typeof Harness.Type;

/**
 * Claude Code's permission modes, as `claude --help` lists them (2.1.333). pi records the
 * mode but does not enforce it in this step (#1, "Approvals and Attention").
 */
export const PermissionMode = Schema.Literals([
  "manual",
  "acceptEdits",
  "auto",
  "plan",
  "dontAsk",
  "bypassPermissions",
]);
export type PermissionMode = typeof PermissionMode.Type;

/**
 * How a Thread's Harness session is born. `tui`, the default for Claude, runs the first turn in
 * a hidden TUI so the session keeps Claude Code's interactive prompt and tools for life (#1,
 * story 26; built in #11). `headless` starts it through the Agent SDK or pi RPC.
 */
export const Born = Schema.Literals(["tui", "headless"]);
export type Born = typeof Born.Type;

/**
 * `auto`, so Headless Threads can work while Ben is away. A Project or Thread can choose a
 * stricter mode. Ben chose this default (review log #20).
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "auto";

/** Thread and Project names. No "/", which separates them in `project/name`. */
export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thread ids are UUIDs, so an id never parses as a name and the reverse. */
export const isThreadId = (value: string): boolean => UUID_PATTERN.test(value);

/** Why `name` cannot be a Thread name, or undefined when it can. */
export const nameProblem = (name: string): string | undefined => {
  if (isThreadId(name)) return `"${name}" looks like a Thread id, so it cannot be a Thread name.`;
  if (!NAME_PATTERN.test(name)) {
    return `"${name}" is not a valid Thread name. Use up to 64 letters, digits, ".", "_", and "-", starting with a letter or digit.`;
  }
  return undefined;
};

/** Levenshtein distance. */
const editDistance = (a: string, b: string): number => {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
};

const MAX_SUGGESTIONS = 5;

/**
 * Candidates close to `wanted`, nearest first, for an error message only. Nothing is ever
 * resolved through this: an unknown name always fails (#1, "Thread record").
 */
export const didYouMean = (wanted: string, candidates: Iterable<string>): Array<string> => {
  const limit = Math.max(2, Math.floor(wanted.length / 3));
  const lowered = wanted.toLowerCase();
  return [...new Set(candidates)]
    .map((candidate) => ({ candidate, distance: editDistance(lowered, candidate.toLowerCase()) }))
    .filter(({ distance }) => distance <= limit)
    .toSorted((a, b) => a.distance - b.distance || (a.candidate < b.candidate ? -1 : 1))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ candidate }) => candidate);
};

export const suggestionSuffix = (suggestions: ReadonlyArray<string>): string =>
  suggestions.length === 0 ? "" : ` Did you mean: ${suggestions.join(", ")}?`;
