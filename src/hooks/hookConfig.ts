/**
 * Which Hooks run for a Thread (ADR-0015): `[hooks]` tables from three layers of Ben's config,
 * read on every use like the rest of it.
 *
 * - global: `config.toml`;
 * - Project: the Thread's Project file;
 * - Role: the Thread's Role, from its global file `roles/<name>.toml` and the Project's
 *   `[roles.<name>.hooks]`, which replaces the global file's entry event by event, as
 *   `[launch]` is replaced.
 *
 * Every layer's Hooks run, in that order. A repository's `.regent.toml` never holds Hooks
 * (ADR-0011, `../workspaces/workspaceConfig.ts`).
 *
 * Each event's entry is read on its own: a mistake disables that entry, or one command in a named
 * table, with the file, key, and problem, and every other Hook keeps working. A script path is
 * absolute, under `~/`, or relative to the config directory in every layer, so a Hook is always a
 * file Ben keeps, never one in a repository.
 *
 * Prior art: Worktrunk's user and project hook layers both run, user first. Deviation: regent's
 * layers are all Ben's own files, and a Role layer replaces its global entry per event.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Role files are read synchronously on every use, as Config is.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Config from "../config/Config.ts";
import { globalRoleFile, globalRoleNames } from "../roles/Roles.ts";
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

/** One command a Hook runs, and where it is defined. */
export const ConfiguredHook = Schema.Struct({
  event: Config.HookEvent,
  /** Its key in a named table, or its event's name. Its commands act as `hook:<name>`. */
  name: Schema.String,
  argv: Schema.Array(Schema.String),
  /** The file that defines it. */
  source: Schema.String,
  /** Its dotted key in that file. */
  key: Schema.String,
  layer: HookLayer,
  /** The Role whose Threads it runs for, for a Role Hook. */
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
  /** In the order they run: by event, then global, Project, and Role. */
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

/** A `[hooks]` table's entries; `prefix` is where the table sits in its file. */
const entriesOf = (
  file: string,
  prefix: string,
  table: unknown,
): Pick<Layer, "entries" | "problems"> => {
  if (table === undefined) return { entries: [], problems: [] };
  if (!Predicate.isObject(table) || Array.isArray(table)) {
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
    // A missing script fails when it runs, raising that Hook's Attention item.
    argv:
      typeof command === "string"
        ? [NodePath.resolve(configDir, Config.expandHome(command))]
        : command,
  };
};

/** A layer's Hooks, each entry and each named command decoded on its own. */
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
        problem: `"${event}" is not a Hook event. Use one of: ${EVENTS.join(", ")}.`,
      });
      continue;
    }
    const named: ReadonlyArray<readonly [string, string, unknown]> =
      Predicate.isObject(entry.value) && !Array.isArray(entry.value)
        ? Object.entries(entry.value).map(([name, value]) => [name, `${key}.${name}`, value])
        : [[event, key, entry.value]];
    for (const [name, at, value] of named) {
      if (!NAME_PATTERN.test(name)) {
        problems.push({
          file,
          key: at,
          problem: `"${name}" is not a valid Hook name. Use letters, digits, ".", "_", and "-", starting with a letter or digit.`,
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

const globalLayer = (config: Config.LoadedConfig): Layer => {
  const file = NodePath.join(config.configDir, "config.toml");
  const settings = config.settings;
  if ("problem" in settings) return { layer: "global", entries: [], problems: [settings] };
  return { layer: "global", ...entriesOf(file, "", settings.hooks) };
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

/** A Role's entries: the global file's, each replaced by the Project's entry for its event. */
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
      const read = entriesOf(file, "", (parsed.value as { readonly hooks?: unknown }).hooks);
      problems.push(...read.problems);
      for (const entry of read.entries) byEvent.set(entry.event, entry);
    } else {
      problems.push(parsed.problem);
    }
  }
  const table = project?.roleTables[role];
  if (project !== undefined && Predicate.isObject(table)) {
    const read = entriesOf(
      project.file,
      `roles.${role}.`,
      (table as { readonly hooks?: unknown }).hooks,
    );
    problems.push(...read.problems);
    for (const entry of read.entries) byEvent.set(entry.event, entry);
  }
  return { layer: "role", role, entries: [...byEvent.values()], problems };
};

const resolve = (config: Config.LoadedConfig, layers: ReadonlyArray<Layer>): HookSet => {
  const sets = layers.map((layer) => hooksOf(config.configDir, layer));
  const eventOrder = (hook: ConfiguredHook) => EVENTS.indexOf(hook.event);
  return {
    // Stable, so within an event the layers keep their order.
    hooks: sets.flatMap((set) => set.hooks).toSorted((a, b) => eventOrder(a) - eventOrder(b)),
    problems: sets.flatMap((set) => set.problems),
  };
};

/**
 * The Hooks that run for a Thread of `project` started from `role`, or for an event about no
 * Thread (`null`): global, then the Project's, then the Role's.
 */
export const threadHooks = (
  config: Config.LoadedConfig,
  thread: { readonly project: string; readonly role: string | null } | null,
): HookSet => {
  const project =
    thread === null ? undefined : config.projects.find((each) => each.name === thread.project);
  return resolve(config, [
    globalLayer(config),
    ...(project === undefined ? [] : [projectLayer(project)]),
    ...(thread?.role == null ? [] : [roleLayer(config, project, thread.role)]),
  ]);
};

/** Every Hook a Project's Threads can run, each Role's included, or only global ones. */
export const allHooks = (config: Config.LoadedConfig, projectName: string | undefined): HookSet => {
  const project = config.projects.find((each) => each.name === projectName);
  const roles = new Set([
    ...globalRoleNames(config.configDir),
    ...Object.keys(project?.roleTables ?? {}),
  ]);
  return resolve(config, [
    globalLayer(config),
    ...(project === undefined ? [] : [projectLayer(project)]),
    ...[...roles].toSorted().map((role) => roleLayer(config, project, role)),
  ]);
};
