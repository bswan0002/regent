/**
 * Which hooks run for a Thread (ADR-0015): `[hooks]` tables from three layers of the user's config,
 * read on every use like the rest of it.
 *
 * - global: `config.toml`;
 * - Project: the Thread's project file;
 * - Role: the Thread's role, from its global file `roles/<name>.toml` and the project's
 *   `[roles.<name>.hooks]`, which replaces the global file's entry event by event, as
 *   `[launch]` is replaced.
 *
 * Every layer's hooks run, in that order. A repository's `.regent.toml` never holds hooks
 * (ADR-0011, `../workspaces/workspaceConfig.ts`).
 *
 * Each event's entry is read on its own: a mistake disables that entry, or one command in a named
 * table, with the file, key, and problem, and every other hook keeps working. A script path is
 * absolute, under `~/`, or relative to the config directory in every layer, so a hook is always a
 * file the user keeps, never one in a repository.
 *
 * Prior art: Worktrunk's user and project hook layers both run, user first. Deviation: regent's
 * layers are all the user's own files, and a role layer replaces its global entry per event.
 */
// @effect-diagnostics nodeBuiltinImport:off -- role files are read synchronously on every use, as Config is.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Config from "../config/Config.ts";
import { globalRoleFile, globalRoleNames } from "../roles/Roles.ts";
import type { ThreadRow } from "../threads/row.ts";
import { NAME_PATTERN } from "../threads/vocabulary.ts";
import { repoHooksProblem } from "../workspaces/workspaceConfig.ts";

const NonEmptyString = Schema.String.check(Schema.isNonEmpty());

/** An argv, or a script path. */
const HookCommand = Schema.Union([
  Schema.Array(NonEmptyString).check(Schema.isMinLength(1)),
  NonEmptyString,
]);

const HookLayer = Schema.Literals(["global", "project", "role"]);
export type HookLayer = typeof HookLayer.Type;

/** One command a hook runs, and where it is defined. */
export const ConfiguredHook = Schema.Struct({
  event: Config.HookEvent,
  /** Its key in a named table, or its event's name. Its commands act as `hook:<name>`. */
  name: Schema.String,
  argv: Schema.Array(Schema.String),
  /** The file and dotted key that define it. */
  source: Schema.String,
  key: Schema.String,
  layer: HookLayer,
  /** The role whose Threads it runs for, for a role hook. */
  role: Schema.optionalKey(Schema.String),
});
export type ConfiguredHook = typeof ConfiguredHook.Type;

export const HookProblem = Schema.Struct({
  file: Schema.String,
  key: Schema.optionalKey(Schema.String),
  problem: Schema.String,
});
export type HookProblem = typeof HookProblem.Type;

export interface HookSet {
  /** In the order they run: by event, then global, project, and role. */
  readonly hooks: ReadonlyArray<ConfiguredHook>;
  /** One per disabled entry or command. */
  readonly problems: ReadonlyArray<HookProblem>;
}

/** One event's entry as a layer wrote it. */
interface Entry {
  readonly file: string;
  readonly key: string;
  readonly event: string;
  readonly value: unknown;
}

interface Layer {
  readonly layer: HookLayer;
  readonly role?: string;
  readonly entries: ReadonlyArray<Entry>;
  readonly problems: ReadonlyArray<HookProblem>;
}

const EVENTS: ReadonlyArray<string> = Config.HookEvent.literals;

const isHookEvent = (event: string): event is Config.HookEvent => EVENTS.includes(event);

/** A TOML table, as opposed to a value or an array. */
const isTable = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value);

const hooksKey = (value: unknown) => (isTable(value) ? value["hooks"] : undefined);

/** A `[hooks]` table's entries; `prefix` is where the table sits in its file. */
const entriesOf = (
  file: string,
  prefix: string,
  table: unknown,
): Pick<Layer, "entries" | "problems"> => {
  if (table === undefined) return { entries: [], problems: [] };
  if (!isTable(table)) {
    return {
      entries: [],
      problems: [
        {
          file,
          key: `${prefix}hooks`,
          problem: "must be a table of events, such as [hooks] with post-create = [...]",
        },
      ],
    };
  }
  return {
    entries: Object.entries(table).map(([event, value]) => ({
      file,
      key: `${prefix}hooks.${event}`,
      event,
      value,
    })),
    problems: [],
  };
};

const commandOf = (
  configDir: string,
  file: string,
  key: string,
  value: unknown,
): { readonly argv: ReadonlyArray<string> } | { readonly problem: HookProblem } => {
  const decoded = Config.decode(HookCommand, file, value);
  if (!decoded.ok) {
    return {
      problem: {
        file,
        key,
        problem: "must be an argv (a list of strings) or a script path",
      },
    };
  }
  const command = decoded.value;
  return {
    // A missing script fails when it runs, raising that hook's attention item.
    argv:
      typeof command === "string"
        ? [NodePath.resolve(configDir, Config.expandHome(command))]
        : command,
  };
};

/** A layer's hooks, each entry and each named command decoded on its own. */
const hooksOf = (configDir: string, layer: Layer): HookSet => {
  const hooks: Array<ConfiguredHook> = [];
  const problems: Array<HookProblem> = [...layer.problems];
  const owner = layer.role === undefined ? {} : { role: layer.role };
  for (const entry of layer.entries) {
    const { file, key, event } = entry;
    if (!isHookEvent(event)) {
      problems.push({
        file,
        key,
        problem: `"${event}" is not a hook event. Use one of: ${EVENTS.join(", ")}.`,
      });
      continue;
    }
    const named: ReadonlyArray<readonly [string, string, unknown]> = isTable(entry.value)
      ? Object.entries(entry.value).map(([name, value]) => [name, `${key}.${name}`, value])
      : [[event, key, entry.value]];
    for (const [name, at, value] of named) {
      if (!NAME_PATTERN.test(name)) {
        problems.push({
          file,
          key: at,
          problem: `"${name}" is not a valid hook name. Use letters, digits, ".", "_", and "-", starting with a letter or digit.`,
        });
        continue;
      }
      const command = commandOf(configDir, file, at, value);
      if ("problem" in command) problems.push(command.problem);
      else
        hooks.push({
          event,
          name,
          argv: command.argv,
          source: file,
          key: at,
          layer: layer.layer,
          ...owner,
        });
    }
  }
  return { hooks, problems };
};

const projectLayer = (project: Config.Project): Layer => {
  const read = entriesOf(project.file, "", project.hooks);
  const repo = repoHooksProblem(project.root);
  return {
    layer: "project",
    entries: read.entries,
    problems: repo === undefined ? read.problems : [...read.problems, repo],
  };
};

/** A role's entries: the global file's, each replaced by the project's entry for its event. */
const roleLayer = (
  config: Config.LoadedConfig,
  project: Config.Project | undefined,
  role: string,
): Layer => {
  const problems: Array<HookProblem> = [];
  const byEvent = new Map<string, Entry>();
  const file = globalRoleFile(config.configDir, role);
  if (NodeFS.existsSync(file)) {
    const parsed = Config.readToml(file);
    if (parsed.ok) {
      const read = entriesOf(file, "", hooksKey(parsed.value));
      problems.push(...read.problems);
      for (const entry of read.entries) byEvent.set(entry.event, entry);
    } else {
      problems.push(parsed.problem);
    }
  }
  if (project !== undefined) {
    const read = entriesOf(project.file, `roles.${role}.`, hooksKey(project.roleTables[role]));
    problems.push(...read.problems);
    for (const entry of read.entries) byEvent.set(entry.event, entry);
  }
  return { layer: "role", role, entries: [...byEvent.values()], problems };
};

/**
 * The layers for a Thread of `projectName` (or none) with the given roles. While `config.toml` is
 * invalid no hook runs at all, and a disabled project's hooks do not run, so each is a problem.
 */
const resolve = (
  config: Config.LoadedConfig,
  projectName: string | undefined,
  roles: (project: Config.Project | undefined) => ReadonlyArray<string>,
): HookSet => {
  const settings = config.settings;
  if ("problem" in settings) {
    return {
      hooks: [],
      problems: [{ ...settings, problem: `${settings.problem} No hook runs until it is fixed.` }],
    };
  }
  const project = config.projects.find((each) => each.name === projectName);
  const disabled = config.projectProblems.find((each) => each.project === projectName);
  const layers: Array<Layer> = [
    {
      layer: "global",
      ...entriesOf(NodePath.join(config.configDir, "config.toml"), "", settings.hooks),
    },
    ...(project === undefined ? [] : [projectLayer(project)]),
    ...roles(project).map((role) => roleLayer(config, project, role)),
  ];
  const sets = layers.map((layer) => hooksOf(config.configDir, layer));
  const eventOrder = (hook: ConfiguredHook) => EVENTS.indexOf(hook.event);
  return {
    // Stable, so within an event the layers keep their order.
    hooks: sets.flatMap((set) => set.hooks).toSorted((a, b) => eventOrder(a) - eventOrder(b)),
    problems: [
      ...sets.flatMap((set) => set.problems),
      ...(disabled === undefined
        ? []
        : [
            {
              ...disabled,
              problem: `${disabled.problem} The project is disabled, so its hooks and its roles' do not run.`,
            },
          ]),
    ],
  };
};

/**
 * The hooks that run for a Thread of `project` started from `role`, or for an event about no
 * Thread (`null`): global, then the project's, then the role's.
 */
export const threadHooks = (
  config: Config.LoadedConfig,
  thread: Pick<ThreadRow, "project" | "role"> | null,
): HookSet => resolve(config, thread?.project, () => (thread?.role == null ? [] : [thread.role]));

/** Every hook a project's Threads can run, each role's included, or only global ones. */
export const allHooks = (config: Config.LoadedConfig, projectName: string | undefined): HookSet =>
  resolve(config, projectName, (project) =>
    [
      ...new Set([...globalRoleNames(config.configDir), ...Object.keys(project?.roleTables ?? {})]),
    ].toSorted(),
  );
