/**
 * Role resolution (#44, "Roles"): the presets a Thread starts from.
 *
 * A Role comes from up to two layers, read on every use like the rest of the user's config:
 * - global: `<configDir>/roles/<name>.toml`;
 * - Project: a `[roles.<name>]` table in the Project file, which overrides the global Role key
 *   by key, or defines a Role only that Project has.
 * The built-in `general` Role is the bottom layer of `general` unless a global file defines it.
 *
 * A field a Role leaves out falls back, at creation, to the Creator's (a Thread's Harness, model,
 * and Permission mode, unless it creates in another Project or under another Parent), then the
 * Project's `[defaults]`, then regent's own. A model nothing names is the Harness's own default
 * (#245): the Thread records the one its Harness reports running. `[launch]` is a single field:
 * a Project table that sets it replaces the global one whole. Its shape is the Harness's
 * (`HarnessDefinition.roleLaunch`, ADR-0010).
 *
 * As in `../config/Config.ts`: unknown keys are errors, and a bad layer disables only its Role,
 * with the file, key, and problem. The check that needs the Harness (`[launch]`) runs when
 * the Role names its Harness; one that inherits its Harness is checked at creation.
 *
 * Prior art: t3code has no Role (its `role` enum adds one prompt line), so this is regent's own
 * design (#44, "Roles"; #1's out-of-scope note).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Role files are read synchronously on every use, as Config is.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Config from "../config/Config.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import { type HarnessRegistry, unknownHarness } from "../harness/HarnessRegistry.ts";
import {
  capPermissionMode,
  DEFAULT_PERMISSION_MODE,
  NAME_PATTERN,
  narrowerMode,
  PermissionMode,
} from "../threads/vocabulary.ts";

export const GENERAL_ROLE = "general";

/** Where a Thread works: the Creator's Workspace, or one of its own (Workspace providers). */
export const Isolation = Schema.Literals(["shared", "isolated"]);
export type Isolation = typeof Isolation.Type;

/** The fields a Role may let a Delegate override (`overridable`). */
const OVERRIDABLE_FIELDS = ["harness", "model", "permission_mode", "isolation", "layout"] as const;
export type OverridableField = (typeof OVERRIDABLE_FIELDS)[number];

const NonEmptyString = Schema.String.check(Schema.isNonEmpty());

const RoleFile = Schema.Struct({
  description: Schema.optionalKey(NonEmptyString),
  harness: Schema.optionalKey(NonEmptyString),
  model: Schema.optionalKey(NonEmptyString),
  permission_mode: Schema.optionalKey(PermissionMode),
  isolation: Schema.optionalKey(Isolation),
  /** A Layout command, as a Project's `layout`: paths are absolute, `~/`, or relative to the Project root. */
  layout: Schema.optionalKey(Config.LayoutValue),
  /** Standing instructions, sent as a `<regent-role>` block ahead of the first Message. */
  instructions: Schema.optionalKey(Schema.String),
  overridable: Schema.optionalKey(Schema.Array(Schema.Literals(OVERRIDABLE_FIELDS))),
  /** Harness-specific: checked against the Harness's `roleLaunch` Schema. */
  launch: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /** Read entry by entry, and event by event across layers, by `../hooks/hookConfig.ts`. */
  hooks: Schema.optionalKey(Schema.Unknown),
});
type RoleFile = typeof RoleFile.Type;
export type RoleField = keyof RoleFile;

/** Where a Role's field came from. */
export type FieldSource = "built-in" | "global" | "project";

export interface FieldValue {
  readonly value: unknown;
  readonly source: FieldSource;
  /** The file that set it; absent for `built-in`. */
  readonly file?: string;
}

/** A Role disabled by a bad layer. */
export interface RoleProblem extends Config.ConfigProblem {
  readonly role: string;
}

const formatRoleProblem = (problem: RoleProblem): string =>
  `Role "${problem.role}" is disabled. ${Config.formatProblem(problem)}`;

/** A Role as `regent roles` lists it: only the fields its layers set, each with its source. */
export interface RoleListing {
  readonly name: string;
  /** Whether it is the Project's `default_role` (or `general` when the Project names none). */
  readonly default: boolean;
  readonly fields: Readonly<Partial<Record<RoleField, FieldValue>>>;
}

export interface RoleList {
  readonly defaultRole: string;
  readonly roles: ReadonlyArray<RoleListing>;
  readonly problems: ReadonlyArray<RoleProblem>;
}

/** A Role resolved for one new Thread: every field concrete. */
export interface ResolvedRole {
  readonly name: string;
  readonly harness: HarnessName;
  readonly model: string | undefined;
  readonly permissionMode: PermissionMode;
  /** Set when the Role's (or a default) mode was broader than the Creator's and stepped down. */
  readonly steppedDownFrom?: PermissionMode;
  readonly isolation: Isolation;
  /** The Layout command, or undefined for the Project's Layout. */
  readonly layout: ReadonlyArray<string> | undefined;
  readonly instructions: string | undefined;
  /** The Role's `[launch]` table, checked against its Harness. Empty when it sets none. */
  readonly launch: Readonly<Record<string, unknown>>;
}

/**
 * Who creates the Thread: the user, uncapped; a Thread, whose settings are the defaults and cap; a
 * Hook whose event an agent or regent caused, capped like a Thread but with the user's defaults (#187);
 * or a Thread creating elsewhere, under another Parent (#226) or in another Project (#233), with
 * the user's defaults and capped by the narrower of its mode and the Role's default.
 */
export type RoleCreator =
  | "human"
  | {
      readonly harness: HarnessName;
      readonly model: string | null;
      readonly permissionMode: PermissionMode;
    }
  | { readonly hook: string; readonly permissionMode: PermissionMode }
  | { readonly elsewhere: true; readonly permissionMode: PermissionMode };

/** Per-Thread choices over the Role's fields: the user's CLI flags, or an agent's overrides. */
export interface RoleOverrides {
  readonly harness?: HarnessName | undefined;
  readonly model?: string | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  readonly isolation?: Isolation | undefined;
  readonly layout?: string | undefined;
}

const OVERRIDE_FIELD: Record<keyof RoleOverrides, OverridableField> = {
  harness: "harness",
  model: "model",
  permissionMode: "permission_mode",
  isolation: "isolation",
  layout: "layout",
};

export interface RoleContext {
  readonly configDir: string;
  /** The Project the Thread is created in, or undefined to list global Roles only. */
  readonly project: Config.Project | undefined;
  readonly harnesses: HarnessRegistry;
}

const GENERAL: RoleFile = {
  description:
    "The Creator's Harness, model, and Permission mode in its own Project, else the Project's, in a shared Workspace. The default Role.",
  isolation: "shared",
  // Everything; the Permission cap still refuses a broader mode.
  overridable: [...OVERRIDABLE_FIELDS],
};

interface Layer {
  readonly source: FieldSource;
  readonly file: string | undefined;
  /** The dotted key a field sits under in the file: "" for a Role file, `roles.<name>.` in a Project file. */
  readonly prefix: string;
  readonly fields: RoleFile;
}

/** A field as a layer set it, with the dotted key that set it. */
interface MergedField extends FieldValue {
  readonly key: string;
}

type Merged = Partial<Record<RoleField, MergedField>>;

const invalidName = (name: string) =>
  `"${name}" is not a valid Role name. Use letters, digits, ".", "_", and "-", starting with a letter or digit.`;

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
 * Why `born` is gone (#208). A Role that still sets it gets this, not an unknown-key error.
 */
const BORN_RETIRED =
  "regent no longer runs a Claude Thread's first turn in a hidden TUI: on Claude Code 2.1.334, a session's tools follow the process that runs each turn, so that TUI gave its Headless turns nothing. Every Thread is born Headless, or in its TUI when it is Attached before its first turn (`regent new --attach`, or a `pre-start` Hook that Attaches).";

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

/** A Role's layers, bottom first; a problem when one is bad; undefined when no layer defines it. */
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

/** The check that needs the Harness: `[launch]` against `harness`. */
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
        `${decoded.problem.problem} (the ${harness} Harness's [launch] settings)`,
        decoded.problem.key === undefined ? "" : `.${decoded.problem.key}`,
      );
    }
  }
  return undefined;
};

/** The Role's merged fields, or why it is disabled, or undefined when no layer defines it. */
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

/** The Role a Delegate starts from when it names none. */
const defaultRoleName = (project: Config.Project | undefined): string =>
  project?.defaultRole ?? GENERAL_ROLE;

/** Every Role the Project can use, with field provenance, and every disabled Role's problem. */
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
      // `regent hooks` lists Hooks, merged event by event rather than as one field.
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
        ? `names Role "${defaultRole}", which is disabled, so Delegates that name no Role are refused.`
        : `names Role "${defaultRole}", which no Role file or [roles.${defaultRole}] table defines.`,
    });
  }
  return { defaultRole, roles, problems };
};

const roleRefusal = (problem: RoleProblem) =>
  `${formatRoleProblem(problem)} Fix it, or start from another Role.`;

/**
 * The Role `name` resolved for a new Thread created by `creator` with `overrides`, or why it
 * cannot be: an unknown or disabled Role, an override the Role does not allow an agent, or a
 * mode broader than the Creator's. The user's overrides (`overridesBy: "human"`) are not
 * subject to the Role's `overridable` list, and the user is uncapped.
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
      refused: `No Role named "${name}". Roles here: ${known.join(", ")}. Define one in ${rolesDir(context.configDir)}/${name}.toml${project === undefined ? "" : ` or as [roles.${name}] in ${project.file}`}.`,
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
          : `Role "${name}" does not fit the ${harness} Harness. ${Config.formatProblem(harnessChecked)}`,
    };
  }
  // A same-Harness Creator's model, even none: its Child then runs the Harness default too.
  const model =
    overrides.model ??
    value<string>("model") ??
    (fromCreator !== undefined && fromCreator.harness === harness
      ? (fromCreator.model ?? undefined)
      : project?.defaults.model);
  if (model === "") return { refused: "The model cannot be empty." };

  const inherited =
    value<PermissionMode>("permission_mode") ??
    fromCreator?.permissionMode ??
    project?.defaults.permissionMode ??
    DEFAULT_PERMISSION_MODE;
  // Elsewhere the Role's default caps too: the caller may not widen it (#226, #233).
  const cap: { readonly mode: PermissionMode | "human"; readonly is?: string } =
    creator === "human"
      ? { mode: "human" }
      : "hook" in creator
        ? {
            mode: creator.permissionMode,
            is: `Hook "${creator.hook}"'s cap, set by the Thread whose event led to it`,
          }
        : "elsewhere" in creator
          ? {
              mode: narrowerMode(inherited, creator.permissionMode),
              is: `the narrower of your mode (${creator.permissionMode}) and Role "${name}"'s default (${inherited})`,
            }
          : { mode: creator.permissionMode };
  const capped = capPermissionMode({
    creator: cap.mode,
    inherited,
    explicit: overrides.permissionMode,
    capIs: cap.is,
  });
  if ("refused" in capped) return { refused: capped.refused };

  // An override is a script path only: an agent's override must not name a command line.
  const layoutValue = overrides.layout ?? value<string | ReadonlyArray<string>>("layout");
  let layout: ReadonlyArray<string> | undefined;
  if (layoutValue !== undefined) {
    const path = Config.layoutPath(layoutValue);
    if (path !== undefined && !NodePath.isAbsolute(path) && project === undefined) {
      return {
        refused: `Role "${name}"'s layout ${path} is a relative path, and a Thread outside any Project has no Project root to resolve it against. Make it absolute or start it with ~/.`,
      };
    }
    const resolved = Config.resolveLayout(layoutValue, project?.root ?? "/");
    if ("problem" in resolved) {
      const where = merged.layout;
      return {
        refused:
          overrides.layout === undefined && where !== undefined
            ? roleRefusal(problemAt(name, where, resolved.problem))
            : `The Layout ${resolved.problem}.`,
      };
    }
    layout = resolved.argv;
  }

  const instructions = value<string>("instructions")?.trim();
  return {
    role: {
      name,
      harness,
      model,
      permissionMode: capped.mode,
      ...(capped.steppedDownFrom === undefined ? {} : { steppedDownFrom: capped.steppedDownFrom }),
      isolation: overrides.isolation ?? value<Isolation>("isolation") ?? "shared",
      layout,
      instructions: instructions === undefined || instructions === "" ? undefined : instructions,
      launch: value<Record<string, unknown>>("launch") ?? {},
    },
  };
};

/**
 * The block a Thread's first delivered prompt opens with, carrying its Role's standing
 * instructions (#44, story 87). In the first Message, not Claude's `--append-system-prompt`,
 * which is fixed at birth and absent from an Attached TUI's resume.
 */
export const roleBlock = (role: string, instructions: string): string =>
  `<regent-role name="${role}">\n${instructions}\n</regent-role>`;
