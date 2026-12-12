/**
 * Role resolution (#44, "roles"): the presets a Thread starts from.
 *
 * A role comes from up to two layers, read on every use like the rest of the user's config:
 * - global: `<configDir>/roles/<name>.toml`;
 * - Project: a `[roles.<name>]` table in the project file, which overrides the global role key
 *   by key, or defines a role only that project has.
 * The built-in `general` role is the bottom layer of `general` unless a global file defines it.
 *
 * A field a role leaves out falls back, at creation, to the creator's (a Thread's harness, model,
 * effort, and permission mode, unless it creates in another project or under another parent), then
 * the project's `[defaults]`, then regent's own. A model nothing names is the harness's own default
 * (#245): the Thread records the one its harness reports running. An effort nothing names is too
 * (#808), and the Thread records none. `[launch]` is a single field:
 * a project table that sets it replaces the global one whole. Its shape is the harness's
 * (`HarnessDefinition.roleLaunch`, ADR-0010).
 *
 * As in `../config/Config.ts`: unknown keys are errors, and a bad layer disables only its role,
 * with the file, key, and problem. The check that needs the harness (`[launch]`) runs when
 * the role names its harness; one that inherits its harness is checked at creation.
 *
 * Prior art: t3code has no role (its `role` enum adds one prompt line), so this is regent's own
 * design (#44, "roles"; #1's out-of-scope note).
 */
// @effect-diagnostics nodeBuiltinImport:off -- role files are read synchronously on every use, as Config is.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { isLayoutName, layoutNames } from "../attach/Layout.ts";
import * as Config from "../config/Config.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import type { ThreadRow } from "../threads/row.ts";
import { effortProblem } from "../harness/effort.ts";
import { type HarnessRegistry, unknownHarness } from "../harness/HarnessRegistry.ts";
import {
  launchTableEnv,
  type RoleLaunchSettings,
  roleLaunchSettings,
} from "../harness/roleLaunch.ts";
import {
  capPermissionMode,
  DEFAULT_PERMISSION_MODE,
  NAME_PATTERN,
  NO_PROJECT,
  PermissionMode,
  ReplyTo,
} from "../threads/vocabulary.ts";

export const GENERAL_ROLE = "general";

/** Where a Thread works: the creator's workspace, or one of its own (workspace providers). */
export const Isolation = Schema.Literals(["shared", "isolated"]);
export type Isolation = typeof Isolation.Type;

/** The fields a role may let an agent's create override (`overridable`). */
const OVERRIDABLE_FIELDS = [
  "harness",
  "model",
  "effort",
  "permission_mode",
  "isolation",
  "layout",
  "attach",
] as const;
export type OverridableField = (typeof OVERRIDABLE_FIELDS)[number];

/** A role's default parent: the Thread that creates, or none. Its own words, never Thread names. */
const DefaultParent = Schema.Literals(["creator", "none"]);
type DefaultParent = typeof DefaultParent.Type;

const NonEmptyString = Schema.String.check(Schema.isNonEmpty());

const RoleFile = Schema.Struct({
  description: Schema.optionalKey(NonEmptyString),
  harness: Schema.optionalKey(NonEmptyString),
  model: Schema.optionalKey(NonEmptyString),
  /** In the harness's own words (#808), checked against the harness at creation. */
  effort: Schema.optionalKey(NonEmptyString),
  permission_mode: Schema.optionalKey(PermissionMode),
  isolation: Schema.optionalKey(Isolation),
  /** A layout command, as a project's `layout`: paths are absolute, `~/`, or relative to the project root. */
  layout: Schema.optionalKey(Config.LayoutValue),
  /** Standing instructions, sent as a `<regent-role>` block (the registry's `roleInstructions`). */
  instructions: Schema.optionalKey(Schema.String),
  overridable: Schema.optionalKey(Schema.Array(Schema.Literals(OVERRIDABLE_FIELDS))),
  /**
   * Who receives a create's Reply when the create does not say (#771): any of parent, creator,
   * and human, or none. A create's own `reply` beats it, whatever `overridable` lists.
   */
  reply: Schema.optionalKey(Schema.Array(ReplyTo)),
  /**
   * The new Thread's parent when the create names none (#852). Defaults to creator. A create's own
   * `parent`, a Thread or null, beats it, whatever `overridable` lists.
   */
  parent: Schema.optionalKey(DefaultParent),
  /** Whether a create opens the new Thread's TUI through its layout (#830). Defaults to false. */
  attach: Schema.optionalKey(Schema.Boolean),
  /** Harness-specific: checked against the harness's `roleLaunch` Schema. */
  launch: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /** Read entry by entry, and event by event across layers, by `../hooks/hookConfig.ts`. */
  hooks: Schema.optionalKey(Schema.Unknown),
});
type RoleFile = typeof RoleFile.Type;
export type RoleField = keyof RoleFile;

/** Where a role's field came from. */
export type FieldSource = "built-in" | "global" | "project";

export interface FieldValue {
  readonly value: unknown;
  readonly source: FieldSource;
  /** The file that set it; absent for `built-in`. */
  readonly file?: string;
}

/** A role disabled by a bad layer. */
export interface RoleProblem extends Config.ConfigProblem {
  readonly role: string;
}

const formatRoleProblem = (problem: RoleProblem): string =>
  `Role "${problem.role}" is disabled. ${Config.formatProblem(problem)}`;

/** A role as `regent roles` lists it: only the fields its layers set, each with its source. */
export interface RoleListing {
  readonly name: string;
  /** Whether it is the project's `default_role` (or `general` when the project names none). */
  readonly default: boolean;
  readonly fields: Readonly<Partial<Record<RoleField, FieldValue>>>;
}

export interface RoleList {
  readonly defaultRole: string;
  readonly roles: ReadonlyArray<RoleListing>;
  readonly problems: ReadonlyArray<RoleProblem>;
}

/** A role resolved for one new Thread: every field concrete. */
export interface ResolvedRole {
  readonly name: string;
  readonly harness: HarnessName;
  readonly model: string | undefined;
  /** Undefined: the harness's own default (#808). */
  readonly effort: string | undefined;
  readonly permissionMode: PermissionMode;
  /** Set when the role's (or a default) mode was broader than a hook's cap and stepped down. */
  readonly steppedDownFrom?: PermissionMode;
  readonly isolation: Isolation;
  /**
   * The layout command, the name of a layout (`tab`, `float`, or a `[layouts]` entry, #782), or
   * undefined for the project's layout.
   */
  readonly layout: ReadonlyArray<string> | string | undefined;
  readonly instructions: string | undefined;
  /** The role's `[launch]` table, checked against its harness. Empty when it sets none. */
  readonly launch: Readonly<Record<string, unknown>>;
  /** The role's `reply`, or undefined when it sets none (#771). */
  readonly reply: ReadonlyArray<ReplyTo> | undefined;
  /** Whether the Thread is attached at creation: the override, else the role's, else false (#830). */
  readonly attach: boolean;
}

/**
 * Who creates the Thread: the user, or a Thread creating elsewhere (under another parent, #226,
 * or in another project, #233), with the user's defaults; a Thread, whose settings are the
 * defaults; or a hook whose event an agent or regent caused, with the user's defaults and capped
 * by the mode of the Thread whose event led to it (#187). Only a hook is capped: an agent has the
 * user's reach (ADR-0020).
 */
export type RoleCreator =
  | "human"
  | {
      readonly harness: HarnessName;
      readonly model: string | null;
      readonly effort: string | null;
      readonly permissionMode: PermissionMode;
    }
  | { readonly hook: string; readonly permissionMode: PermissionMode };

/** Per-Thread choices over the role's fields: the user's CLI flags, or an agent's overrides. */
export interface RoleOverrides {
  readonly harness?: HarnessName | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  readonly isolation?: Isolation | undefined;
  readonly layout?: string | undefined;
  readonly attach?: boolean | undefined;
}

const OVERRIDE_FIELD: Record<keyof RoleOverrides, OverridableField> = {
  harness: "harness",
  model: "model",
  effort: "effort",
  permissionMode: "permission_mode",
  isolation: "isolation",
  layout: "layout",
  attach: "attach",
};

export interface RoleContext {
  readonly configDir: string;
  /** The project the Thread is created in, or undefined to list global roles only. */
  readonly project: Config.Project | undefined;
  readonly harnesses: HarnessRegistry;
}

const GENERAL: RoleFile = {
  description:
    "The creator's harness, model, effort, and permission mode in its own project, else the project's, in a shared workspace. The default role.",
  isolation: "shared",
  // Everything; the permission cap still refuses a broader mode.
  overridable: [...OVERRIDABLE_FIELDS],
};

interface Layer {
  readonly source: FieldSource;
  readonly file: string | undefined;
  /** The dotted key a field sits under in the file: "" for a role file, `roles.<name>.` in a project file. */
  readonly prefix: string;
  readonly fields: RoleFile;
}

/** A field as a layer set it, with the dotted key that set it. */
interface MergedField extends FieldValue {
  readonly key: string;
}

type Merged = Partial<Record<RoleField, MergedField>>;

const invalidName = (name: string) =>
  `"${name}" is not a valid role name. Use letters, digits, ".", "_", and "-", starting with a letter or digit.`;

const rolesDir = (configDir: string) => NodePath.join(configDir, "roles");

export const globalRoleFile = (configDir: string, name: string): string =>
  NodePath.join(rolesDir(configDir), `${name}.toml`);

export const globalRoleNames = (configDir: string): Array<string> => {
  try {
    return NodeFS.readdirSync(rolesDir(configDir))
      .filter((entry) => entry.endsWith(".toml"))
      .map((entry) => entry.slice(0, -".toml".length));
  } catch {
    return [];
  }
};

/**
 * Why `born` is gone (#208). A role that still sets it gets this, not an unknown-key error.
 */
const BORN_RETIRED =
  "Regent no longer runs a Claude Thread's first turn in a hidden TUI: on Claude Code 2.1.334, a session's tools follow the process that runs each turn, so that TUI gave its headless turns nothing. Every Thread is born headless, or in its TUI when it is attached before its first turn (`regent create --attach`, or a `pre-start` hook that attaches).";

/** The problem with a layer that still sets `born`, at the key that sets it, if it does. */
const retiredBorn = (fields: unknown): { key: string; problem: string } | undefined => {
  if (fields === null || typeof fields !== "object") return undefined;
  if (Object.hasOwn(fields, "born")) {
    return { key: "born", problem: `\`born\` was removed. ${BORN_RETIRED} Delete the key.` };
  }
  const overridable = (fields as { readonly overridable?: unknown }).overridable;
  if (Array.isArray(overridable) && overridable.includes("born")) {
    return {
      key: "overridable",
      problem: `lists "born", which was removed. ${BORN_RETIRED} Take it out of the list.`,
    };
  }
  return undefined;
};

/** A role's layers, bottom first; a problem when one is bad; undefined when no layer defines it. */
const layersOf = (
  context: RoleContext,
  name: string,
): ReadonlyArray<Layer> | RoleProblem | undefined => {
  const layers: Array<Layer> = [];
  const file = globalRoleFile(context.configDir, name);
  if (NodeFS.existsSync(file)) {
    if (!NAME_PATTERN.test(name)) {
      return {
        role: name,
        file,
        problem: invalidName(name),
      };
    }
    const parsed = Config.readToml(file);
    if (!parsed.ok) return { role: name, ...parsed.problem };
    const retired = retiredBorn(parsed.value);
    if (retired !== undefined) return { role: name, file, ...retired };
    const decoded = Config.decode(RoleFile, file, parsed.value);
    if (!decoded.ok) return { role: name, ...decoded.problem };
    layers.push({ source: "global", file, prefix: "", fields: decoded.value });
  } else if (name === GENERAL_ROLE) {
    layers.push({ source: "built-in", file: undefined, prefix: "", fields: GENERAL });
  }
  const project = context.project;
  if (project !== undefined && Object.hasOwn(project.roleTables, name)) {
    const prefix = `roles.${name}`;
    if (!NAME_PATTERN.test(name)) {
      return {
        role: name,
        file: project.file,
        key: prefix,
        problem: invalidName(name),
      };
    }
    const retired = retiredBorn(project.roleTables[name]);
    if (retired !== undefined) {
      return {
        role: name,
        file: project.file,
        key: `${prefix}.${retired.key}`,
        problem: retired.problem,
      };
    }
    const decoded = Config.decode(RoleFile, project.file, project.roleTables[name]);
    if (!decoded.ok) {
      const key = decoded.problem.key === undefined ? prefix : `${prefix}.${decoded.problem.key}`;
      return { role: name, file: project.file, key, problem: decoded.problem.problem };
    }
    layers.push({
      source: "project",
      file: project.file,
      prefix: `${prefix}.`,
      fields: decoded.value,
    });
  }
  return layers.length === 0 ? undefined : layers;
};

const merge = (layers: ReadonlyArray<Layer>): Merged => {
  const merged: Record<string, MergedField> = {};
  for (const layer of layers) {
    for (const [field, value] of Object.entries(layer.fields)) {
      merged[field] = {
        value,
        source: layer.source,
        ...(layer.file === undefined ? {} : { file: layer.file }),
        key: `${layer.prefix}${field}`,
      };
    }
  }
  return merged as Merged;
};

const problemAt = (
  name: string,
  entry: MergedField,
  problem: string,
  keySuffix = "",
): RoleProblem => ({
  role: name,
  // A built-in field is never wrong; a problem always names a file.
  file: entry.file ?? "(built-in)",
  key: `${entry.key}${keySuffix}`,
  problem,
});

/** The check that needs the harness: `[launch]` against `harness`. */
const checkAgainstHarness = (
  name: string,
  merged: Merged,
  harness: HarnessName,
  harnesses: HarnessRegistry,
  harnessEntry: MergedField | undefined,
): RoleProblem | string | undefined => {
  const definition = harnesses.get(harness);
  if (definition === undefined) {
    const message = unknownHarness(harness, harnesses.names);
    return harnessEntry === undefined ? message : problemAt(name, harnessEntry, message);
  }
  const launch = merged.launch;
  if (launch !== undefined) {
    const decoded = Config.decode(definition.roleLaunch, launch.file ?? "", launch.value);
    if (!decoded.ok) {
      return problemAt(
        name,
        launch,
        `${decoded.problem.problem} (the ${harness} harness's [launch] settings)`,
        decoded.problem.key === undefined ? "" : `.${decoded.problem.key}`,
      );
    }
  }
  return undefined;
};

/** The role's merged fields, or why it is disabled, or undefined when no layer defines it. */
const loadRole = (context: RoleContext, name: string): Merged | RoleProblem | undefined => {
  const layers = layersOf(context, name);
  if (layers === undefined || "problem" in layers) return layers;
  const merged = merge(layers);
  if (merged.harness !== undefined) {
    const problem = checkAgainstHarness(
      name,
      merged,
      merged.harness.value as string,
      context.harnesses,
      merged.harness,
    );
    if (problem !== undefined) {
      return typeof problem === "string" ? problemAt(name, merged.harness, problem) : problem;
    }
  }
  return merged;
};

/** The role a create starts from when it names none. */
const defaultRoleName = (project: Config.Project | undefined): string =>
  project?.defaultRole ?? GENERAL_ROLE;

/** Every role the project can use, with field provenance, and every disabled role's problem. */
export const listRoles = (context: RoleContext): RoleList => {
  const project = context.project;
  const names = new Set([
    GENERAL_ROLE,
    ...globalRoleNames(context.configDir),
    ...Object.keys(project?.roleTables ?? {}),
  ]);
  const defaultRole = defaultRoleName(project);
  const roles: Array<RoleListing> = [];
  const problems: Array<RoleProblem> = [];
  for (const name of [...names].toSorted()) {
    const loaded = loadRole(context, name);
    if (loaded === undefined) continue;
    if ("problem" in loaded) {
      problems.push(loaded as RoleProblem);
      continue;
    }
    const fields: Partial<Record<RoleField, FieldValue>> = {};
    for (const [field, entry] of Object.entries(loaded) as Array<[RoleField, MergedField]>) {
      // `regent hooks` lists hooks, merged event by event rather than as one field.
      if (field === "hooks") continue;
      fields[field] = {
        value: entry.value,
        source: entry.source,
        ...(entry.file === undefined ? {} : { file: entry.file }),
      };
    }
    roles.push({ name, default: name === defaultRole, fields });
  }
  if (project !== undefined && !roles.some((role) => role.name === defaultRole)) {
    const disabled = problems.some((problem) => problem.role === defaultRole);
    problems.push({
      role: defaultRole,
      file: project.file,
      key: "default_role",
      problem: disabled
        ? `names role "${defaultRole}", which is disabled, so creates that name no role are refused.`
        : `names role "${defaultRole}", which no role file or [roles.${defaultRole}] table defines.`,
    });
  }
  return { defaultRole, roles, problems };
};

/**
 * The parent role `name` gives a create that names none (#852). It is read before the role is
 * resolved, since the parent decides where the Thread is created; a role that is missing or
 * disabled gives the default, and `resolveRole` then refuses it.
 */
export const defaultParentOf = (context: RoleContext, name: string | undefined): DefaultParent => {
  const loaded = loadRole(context, name ?? defaultRoleName(context.project));
  if (loaded === undefined || "problem" in loaded) return "creator";
  return ((loaded as Merged).parent?.value as DefaultParent | undefined) ?? "creator";
};

const roleRefusal = (problem: RoleProblem) =>
  `${formatRoleProblem(problem)} Fix it, or start from another role.`;

/**
 * The role `name` resolved for a new Thread created by `creator` with `overrides`, or why it
 * cannot be: an unknown or disabled role, an override the role does not allow an agent, or a
 * mode broader than a hook's cap. The user's overrides (`overridesBy: "human"`) are not
 * subject to the role's `overridable` list. Only a hook is capped (ADR-0020).
 */
export const resolveRole = (
  context: RoleContext & {
    readonly name: string;
    readonly creator: RoleCreator;
    readonly overrides: RoleOverrides;
    readonly overridesBy: "human" | "agent";
  },
): { readonly role: ResolvedRole } | { readonly refused: string } => {
  const { name, creator, overrides, harnesses } = context;
  const project = context.project;
  const loaded = loadRole(context, name);
  if (loaded === undefined) {
    const known = listRoles(context).roles.map((role) => role.name);
    return {
      refused: `No role named "${name}". Roles here: ${known.join(", ")}. Define one in ${rolesDir(context.configDir)}/${name}.toml${project === undefined ? "" : ` or as [roles.${name}] in ${project.file}`}.`,
    };
  }
  if ("problem" in loaded) return { refused: roleRefusal(loaded as RoleProblem) };
  const merged = loaded;
  const value = <A>(field: RoleField) => merged[field]?.value as A | undefined;

  if (context.overridesBy === "agent") {
    const allowed = new Set(value<ReadonlyArray<OverridableField>>("overridable") ?? []);
    const refused = (Object.keys(overrides) as Array<keyof RoleOverrides>)
      .filter((key) => overrides[key] !== undefined)
      .map((key) => OVERRIDE_FIELD[key])
      .filter((field) => !allowed.has(field));
    if (refused.length > 0) {
      return {
        refused: `Role "${name}" does not let an agent override ${refused.join(", ")}. It allows: ${allowed.size === 0 ? "nothing" : [...allowed].join(", ")}.`,
      };
    }
  }

  const fromCreator = creator === "human" || !("harness" in creator) ? undefined : creator;
  const harness =
    overrides.harness ??
    value<string>("harness") ??
    fromCreator?.harness ??
    project?.defaults.harness ??
    harnesses.default.name;
  const harnessChecked = checkAgainstHarness(
    name,
    merged,
    harness,
    harnesses,
    overrides.harness === undefined ? merged.harness : undefined,
  );
  if (harnessChecked !== undefined) {
    return {
      refused:
        typeof harnessChecked === "string"
          ? harnessChecked
          : `Role "${name}" does not fit the ${harness} harness. ${Config.formatProblem(harnessChecked)}`,
    };
  }
  // A same-harness creator's model, even none: its child then runs the harness default too.
  const model =
    overrides.model ??
    value<string>("model") ??
    (fromCreator !== undefined && fromCreator.harness === harness
      ? (fromCreator.model ?? undefined)
      : project?.defaults.model);
  if (model === "") return { refused: "The model cannot be empty." };
  // Effort follows model's chain exactly (#808): a same-harness creator's, even none.
  const sameHarnessCreator = fromCreator !== undefined && fromCreator.harness === harness;
  const effortFrom: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
    [overrides.effort, undefined],
    [value<string>("effort"), `role "${name}"'s effort`],
    sameHarnessCreator
      ? [fromCreator.effort ?? undefined, "the creator's effort"]
      : [project?.defaults.effort, "the project's [defaults].effort"],
  ];
  const [effort, effortSource] = effortFrom.find(([each]) => each !== undefined) ?? [
    undefined,
    undefined,
  ];
  if (effort !== undefined) {
    const refusal = effortProblem(
      harnesses.get(harness),
      effort,
      (value<Record<string, unknown>>("launch")?.["args"] as ReadonlyArray<string> | undefined) ??
        [],
      effortSource,
    );
    if (refusal !== undefined) return { refused: refusal };
  }

  const inherited =
    value<PermissionMode>("permission_mode") ??
    fromCreator?.permissionMode ??
    project?.defaults.permissionMode ??
    DEFAULT_PERMISSION_MODE;
  // Only a hook is capped; the user and agents are not (ADR-0020).
  const cap: { readonly mode: PermissionMode | "human"; readonly is?: string } =
    creator !== "human" && "hook" in creator
      ? {
          mode: creator.permissionMode,
          is: `hook "${creator.hook}"'s cap, set by the Thread whose event led to it`,
        }
      : { mode: "human" };
  const capped = capPermissionMode({
    creator: cap.mode,
    inherited,
    explicit: overrides.permissionMode,
    capIs: cap.is,
  });
  if ("refused" in capped) return { refused: capped.refused };

  // An override is a script path only: an agent's override must not name a command line.
  const layoutValue = overrides.layout ?? value<string | ReadonlyArray<string>>("layout");
  let layout: ReadonlyArray<string> | string | undefined;
  const settings = layoutValue === undefined ? undefined : Config.load(context.configDir).settings;
  const layouts = settings === undefined || "problem" in settings ? {} : settings.layouts;
  // A bare word that names a layout is that layout, read at each attach.
  if (layoutValue !== undefined && isLayoutName(layoutValue, layouts)) {
    layout = layoutValue;
  } else if (layoutValue !== undefined) {
    const path = Config.layoutPath(layoutValue);
    if (path !== undefined && !NodePath.isAbsolute(path) && project === undefined) {
      return {
        refused: `Role "${name}"'s layout ${path} is a relative path, and a Thread outside any project has no project root to resolve it against. Make it absolute or start it with ~/.`,
      };
    }
    const resolved = Config.resolveLayout(layoutValue, project?.root ?? "/");
    if ("problem" in resolved) {
      const where = merged.layout;
      // A bare word may have been meant as a layout's name.
      const problem =
        typeof layoutValue === "string" && !/[/~]/.test(layoutValue)
          ? `${resolved.problem}, and no layout is named ${layoutValue} (the layouts are ${layoutNames(layouts).join(", ")})`
          : resolved.problem;
      return {
        refused:
          overrides.layout === undefined && where !== undefined
            ? roleRefusal(problemAt(name, where, problem))
            : `The layout ${problem}.`,
      };
    }
    layout = resolved.argv;
  }

  const instructions = instructionsOf(value<string>("instructions"));
  return {
    role: {
      name,
      harness,
      model,
      effort,
      permissionMode: capped.mode,
      ...(capped.steppedDownFrom === undefined ? {} : { steppedDownFrom: capped.steppedDownFrom }),
      isolation: overrides.isolation ?? value<Isolation>("isolation") ?? "shared",
      layout,
      instructions,
      launch: value<Record<string, unknown>>("launch") ?? {},
      reply: value<ReadonlyArray<ReplyTo>>("reply"),
      attach: overrides.attach ?? value<boolean>("attach") ?? false,
    },
  };
};

/** Where a Thread's role is read from now: the config directory, and the harnesses it is checked with. */
export interface RoleSource {
  readonly configDir: string;
  readonly harnesses: HarnessRegistry;
}

/** The Thread fields that name its role. */
type ThreadRole = Pick<ThreadRow, "project" | "role">;

/** Trimmed instructions, or undefined for none. */
const instructionsOf = (value: unknown): string | undefined => {
  const trimmed = typeof value === "string" ? value.trim() : undefined;
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/**
 * The Thread's role as the config sets it now (#497), so an edit reaches its existing Threads. Undefined
 * when it cannot be read: the role, or its project, is disabled or gone. The creation-time copy then
 * stands in, so a typo mid-edit strips nothing.
 */
const roleNow = (source: RoleSource, thread: ThreadRole) => {
  if (thread.role === null) return undefined;
  const config = Config.load(source.configDir);
  const project = config.projects.find((each) => each.name === thread.project);
  if (project === undefined && thread.project !== NO_PROJECT) return undefined;
  const loaded = loadRole({ ...source, project }, thread.role);
  if (loaded === undefined || "problem" in loaded) return undefined;
  const env = loaded.launch === undefined ? {} : launchTableEnv(loaded.launch.value);
  if (env === undefined) return undefined;
  return { env, instructions: instructionsOf(loaded.instructions?.value) };
};

/**
 * The role's `[launch] args` the Thread was created with, on the harness it had then; none once it
 * has moved to another (#851), whose flags are its own.
 */
export const threadLaunchArgs = (
  thread: Pick<ThreadRow, "launch" | "launch_harness" | "harness">,
): ReadonlyArray<string> =>
  (thread.launch_harness ?? thread.harness) === thread.harness
    ? roleLaunchSettings(thread.launch).args
    : [];

/**
 * The `[launch]` settings a Thread's next launch applies: its role's env as the config sets it now,
 * and the args it was created with (#497).
 */
export const threadLaunchSettings = (
  source: RoleSource,
  /** `launch`: the role's `[launch]` table the Thread was created with, as JSON. */
  thread: ThreadRole & Pick<ThreadRow, "launch" | "launch_harness" | "harness">,
): RoleLaunchSettings => ({
  args: threadLaunchArgs(thread),
  env: roleNow(source, thread)?.env ?? roleLaunchSettings(thread.launch).env,
});

/**
 * The block a Thread's first delivered prompt opens with, carrying its role's standing
 * instructions (#44, story 87), or a turn the user typed first takes from the harness's hook
 * (`Inbox.joinPrompt`, #842). In the first Message, not Claude's `--append-system-prompt`,
 * which is fixed at birth and absent from an attached TUI's resume. Codex and OpenCode hold it in
 * the session's instructions instead (the registry's `roleInstructions`, #844).
 */
const roleBlock = (role: string, instructions: string): string =>
  `<regent-role name="${role}">\n${instructions}\n</regent-role>`;

/** The `<regent-role>` block for the Thread, from its role's instructions as the config sets them now (#497). */
export const threadRoleBlock = (
  source: RoleSource,
  /** `role_instructions`: the instructions the Thread was created with. */
  thread: ThreadRole & Pick<ThreadRow, "role_instructions">,
): string | undefined => {
  if (thread.role === null) return undefined;
  const now = roleNow(source, thread);
  const instructions = now === undefined ? thread.role_instructions : now.instructions;
  return instructions === null || instructions === undefined
    ? undefined
    : roleBlock(thread.role, instructions);
};
