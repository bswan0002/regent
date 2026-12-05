/**
 * Thread and project vocabulary shared by config, the Threads module, and the CLI: the
 * permission mode schema, how a mode and a model show, Thread name rules, and "did you mean"
 * suggestions.
 * Harness names come from the harness registry (`../harness/`, ADR-0010).
 *
 * t3code's counterpart is `RuntimeMode` (`packages/contracts/src/providerPolicy.ts:25-32`,
 * commit 73c1866). Deviation: a permission mode is Claude Code's own mode, passed through
 * unchanged, where t3code maps four provider-neutral modes. The default is `manual`, not
 * t3code's `full-access`, because #1 has headless Threads ask the user through approvals. t3code
 * has no Thread names, so the name rules and suggestions follow #1's "Thread record".
 */
import * as Schema from "effect/Schema";
import type { ThreadView } from "./operations.ts";

/**
 * Claude Code's permission modes, as `claude --help` lists them (2.1.333). pi records the
 * mode but does not enforce it in this step (#1, "approvals and attention").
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
 * A Thread's mode as `regent list` and `regent tui` show it. The fleet keeps an archived Thread
 * while it holds an attention item (#53), and a bare `archived` there reads as an archive that
 * failed (#512), so the mode says what waits on the user. A settled Thread (#511) shows `settled`.
 */
export const modeLabel = (
  thread: Pick<
    ThreadView,
    "mode" | "archivedAt" | "settledAt" | "attentionCount" | "attentionKinds"
  >,
): string => {
  if (thread.archivedAt === null) return thread.settledAt == null ? thread.mode : "settled";
  if (thread.attentionCount === 0) return "archived";
  return thread.attentionKinds?.includes("workspace-kept") === true
    ? "archived · workspace kept"
    : "archived · needs you";
};

/** A Thread's model as the user reads it: none yet means its harness's own default (#245). */
export const modelLabel = (model: string | null, harness: string) =>
  model ?? `${harness}'s default`;

/**
 * How much each mode allows, for the partial order `plan`, `dontAsk` ≤ `manual` < `acceptEdits`
 * < `auto` < `bypassPermissions` (#44, story 18). `plan` and `dontAsk` share the bottom rank but
 * are not comparable: each forbids something the other allows.
 */
const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  dontAsk: 0,
  manual: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
};

/**
 * Whether `child` allows nothing that `creator` does not. Follows t3code's `runtimeModeRank`
 * (`apps/server/src/mcp/delegatedTaskModes.ts:15-26`, commit 73c1866). Deviation: a partial
 * order, not a total one, because regent passes Claude's own modes through, and `plan` and
 * `dontAsk` restrict different things.
 */
export const isNoBroaderThan = (child: PermissionMode, creator: PermissionMode): boolean =>
  child === creator || PERMISSION_RANK[child] < PERMISSION_RANK[creator];

/** The narrower of two permission modes. */
export const narrowerMode = (a: PermissionMode, b: PermissionMode): PermissionMode =>
  isNoBroaderThan(a, b) ? a : b;

export type CappedPermissionMode =
  | { readonly mode: PermissionMode; readonly steppedDownFrom?: PermissionMode }
  | { readonly refused: string };

/**
 * A new Thread's permission mode under its creator's cap (#44, "permission modes"), as t3code's
 * `resolveRuntimeMode` (`delegatedTaskModes.ts:39-77`): an `explicit` mode broader than the
 * creator's is refused, and an `inherited` one (the role's or the project's default) steps down
 * to the creator's mode. The user is uncapped.
 */
export const capPermissionMode = (options: {
  readonly creator: PermissionMode | "human";
  readonly inherited: PermissionMode;
  readonly explicit?: PermissionMode | undefined;
  /** Whose mode the cap is, for a refusal. The creating Thread's when undefined. */
  readonly capIs?: string | undefined;
}): CappedPermissionMode => {
  const { creator, inherited, explicit } = options;
  if (creator === "human") return { mode: explicit ?? inherited };
  if (explicit !== undefined) {
    return isNoBroaderThan(explicit, creator)
      ? { mode: explicit }
      : {
          refused: `Permission mode ${explicit} is broader than ${creator}, ${options.capIs ?? "the creating Thread's mode"}, so it is refused. Ask for ${creator} or a narrower mode, or leave the mode out to step down to ${creator}.`,
        };
  }
  return isNoBroaderThan(inherited, creator)
    ? { mode: inherited }
    : { mode: creator, steppedDownFrom: inherited };
};

/**
 * `auto`, so headless Threads can work while the user is away. A project or Thread can choose a
 * stricter mode. The user chose this default (review log #20).
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "auto";

/** Thread and project names. No "/", which separates them in `project/name`. */
export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The built-in project that holds every Thread outside any project (ADR-0016), so `~/name`
 * addresses one. `NAME_PATTERN` keeps it from being a project's name. Text never calls it a
 * project: it says "no project" or "outside any project".
 */
export const NO_PROJECT = "~";

/** Where a Thread is, for a sentence: `in Project "x"`, or `outside any Project`. */
export const inProject = (project: string): string =>
  project === NO_PROJECT ? "outside any project" : `in project "${project}"`;

/** A scope for a heading: `in Project x`, or `outside any Project`. */
export const scopePhrase = (project: string): string =>
  project === NO_PROJECT ? "outside any project" : `in project ${project}`;

/** A project as a heading names it: its name, or `No Project`. */
export const projectHeading = (project: string): string =>
  project === NO_PROJECT ? "No project" : project;

/**
 * What a label names a Thread by. A row, a pick of one, a view, or two columns from a join all
 * fit. The three forms below are how text names a Thread (#612); write none of them by hand.
 */
interface Named {
  readonly project: string;
  readonly name: string;
}

/**
 * A Thread's qualified name: `project/name`, or `~/name` for one outside any project, since
 * that is the built-in project that holds it (ADR-0016). Any command takes it.
 */
export const qualifiedName = (thread: Named): string => `${thread.project}/${thread.name}`;

/**
 * A Thread's name as a Thread in `project` addresses it: its bare name inside that project, else
 * its qualified name.
 */
export const nameSeenFrom = (thread: Named, project: string): string =>
  thread.project === project ? thread.name : qualifiedName(thread);

/** The note label: `Thread "a" in project "x"`, or `Thread "a" (no project)`. */
export const threadLabel = (thread: Named) =>
  thread.project === NO_PROJECT
    ? `Thread "${thread.name}" (no project)`
    : `Thread "${thread.name}" in project "${thread.project}"`;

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

/** `count noun`, with the noun plural unless the count is one. */
export const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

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
