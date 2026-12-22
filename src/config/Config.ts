/**
 * The user's config: Daemon settings in `<configDir>/config.toml` and one project per
 * `<configDir>/projects/<name>.toml`.
 *
 * Follows t3code's settings decode (`apps/server/src/serverSettings.ts:518-549`, commit
 * 73c1866): Schema-decode to an Exit and report each issue with its path. Deviations, from
 * #1 and its prior-art comment (section 20):
 * - TOML, not JSON, parsed with smol-toml.
 * - A bad file is a hard failure with the file, key, and problem, not a silent fallback to
 *   defaults. Its blast radius is the file: a bad `config.toml` fails Thread commands, and a
 *   bad project file disables only that project.
 * - Unknown keys are errors, so a typo never silently does nothing.
 * - Files are read on every use, not watched, so an edit takes effect on the next command.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Config is read synchronously on every use by plain functions, outside Effect.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Toml from "smol-toml";
import { BuiltInHarnessName } from "../harness/builtIn.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import { NAME_PATTERN, PermissionMode } from "../threads/vocabulary.ts";
import { checkoutsOf } from "../workspaces/git.ts";
import { shellWords } from "./shellWords.ts";

/** Where the user's config lives. One per user. */
export const defaultConfigDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.REGENT_CONFIG_DIR ??
  NodePath.join(
    env.XDG_CONFIG_HOME ?? NodePath.join(env.HOME ?? NodeOS.homedir(), ".config"),
    "regent",
  );

/** One thing wrong with one config file. `key` is a dotted path, or absent for the whole file. */
export interface ConfigProblem {
  readonly file: string;
  readonly key?: string;
  readonly problem: string;
}

export const formatProblem = (problem: ConfigProblem): string =>
  `${problem.file}: ${problem.key === undefined ? "" : `${problem.key}: `}${problem.problem}`;

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonEmptyString = Schema.String.check(Schema.isNonEmpty());

/** The events a hook runs on (ADR-0015): `post-` ones after their event, `pre-start` before a Thread's first delivery. */
export const HookEvent = Schema.Literals([
  "pre-start",
  "post-create",
  "post-archive",
  "post-request-start",
  "post-request-end",
  "post-pr-change",
  "post-attention",
  "post-attach",
  "post-detach",
  "post-parent-attach",
  "post-parent-detach",
]);
export type HookEvent = typeof HookEvent.Type;

/** A `layout` as written: a script path, or an argv. */
export const LayoutValue = Schema.Union([NonEmptyString, Schema.NonEmptyArray(NonEmptyString)]);

/** An `editor` as written: a command line, quoted as in `VISUAL`, or an argv. */
const EditorValue = LayoutValue.check(
  Schema.makeFilter((value) => {
    const words = typeof value === "string" ? shellWords(value) : value;
    if (words === null) return "has an unfinished quote or escape";
    return words[0]?.trim() ? undefined : "names no program";
  }),
);

const OpenAction = Schema.Literals(["chat", "attach"]);
const ClickAction = Schema.Literals(["chat", "attach", "select"]);
const HexColour = Schema.String.pipe(
  Schema.refine((value): value is `#${string}` => /^#[0-9a-f]{6}$/i.test(value), {
    message: 'Use # and six hex digits, such as "#ce9178".',
  }),
);
export type HexColour = typeof HexColour.Type;

/** The `[tui.colors]` table (#880). An unset key keeps the terminal's own colour, but `speaker` stands in for `human` and `agent`. */
const TuiColors = Schema.Struct({
  accent: Schema.optionalKey(HexColour),
  speaker: Schema.optionalKey(HexColour),
  human: Schema.optionalKey(HexColour),
  agent: Schema.optionalKey(HexColour),
  heading: Schema.optionalKey(HexColour),
  code: Schema.optionalKey(HexColour),
  link: Schema.optionalKey(HexColour),
  list: Schema.optionalKey(HexColour),
  info: Schema.optionalKey(HexColour),
  muted: Schema.optionalKey(HexColour),
  selection: Schema.optionalKey(HexColour),
  hover: Schema.optionalKey(HexColour),
});
export type TuiColors = typeof TuiColors.Type;

const TuiTable = Schema.Struct({
  open: Schema.optionalKey(OpenAction),
  click: Schema.optionalKey(ClickAction),
  hints: Schema.optionalKey(Schema.Boolean),
  editor: Schema.optionalKey(EditorValue),
  chat_enter: Schema.optionalKey(LayoutValue),
  chat_leave: Schema.optionalKey(LayoutValue),
  colors: Schema.optionalKey(TuiColors),
});

export interface TuiSettings {
  readonly open: typeof OpenAction.Type;
  /** Absent, a click does what `open` says. */
  readonly click?: typeof ClickAction.Type;
  /** Whether the screens show reminders of keys. */
  readonly hints: boolean;
  /** The editor's argv, which beats `VISUAL` and `EDITOR`. */
  readonly editor?: ReadonlyArray<string>;
  readonly chatEnter?: ReadonlyArray<string>;
  readonly chatLeave?: ReadonlyArray<string>;
  readonly colors?: TuiColors;
}

const SettingsFile = Schema.Struct({
  tui: Schema.optionalKey(TuiTable),
  wake_budget: Schema.optionalKey(PositiveInt),
  headless_idle_timeout_seconds: Schema.optionalKey(NonNegativeInt),
  hooks: Schema.optionalKey(Schema.Unknown),
  layouts: Schema.optionalKey(Schema.Record(NonEmptyString, LayoutValue)),
  max_child_depth: Schema.optionalKey(PositiveInt),
  max_live_children: Schema.optionalKey(PositiveInt),
  question_attention_after_seconds: Schema.optionalKey(PositiveInt),
  request_attention_after_seconds: Schema.optionalKey(PositiveInt),
  turn_silent_after_seconds: Schema.optionalKey(PositiveInt),
  turn_silent_tool_after_seconds: Schema.optionalKey(PositiveInt),
  resume_after_usage_limit: Schema.optionalKey(Schema.Boolean),
  usage_limit_fallback_seconds: Schema.optionalKey(PositiveInt),
});

export interface DaemonSettings {
  /** Local to the user's TUI. Only the user config can supply its commands. */
  readonly tui: TuiSettings;
  /** Unsolicited Messages that may wake a Thread before the user next speaks to it. */
  readonly wakeBudget: number;
  /** How long a headless process stays warm after a turn. */
  readonly headlessIdleTimeoutSeconds: number;
  /**
   * The `[hooks]` table as written. `../hooks/hookConfig.ts` reads it entry by entry, so a bad
   * entry disables only itself, never `config.toml`.
   */
  readonly hooks: unknown;
  /**
   * The `[layouts]` table (#782): named layout commands, as argvs, which `regent attach --layout`
   * and a role's `layout` name. An entry named `tab` or `float` replaces that built-in layout.
   */
  readonly layouts: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Child limits, unless a project sets its own (#44). */
  readonly limits: ChildLimits;
  /** How long a question waits unanswered before it becomes an attention item. */
  readonly questionAttentionAfterSeconds: number;
  /** How long a Request stays open before it becomes an attention item. */
  readonly requestAttentionAfterSeconds: number;
  /** How long a watched turn goes without a driver event before it becomes an attention item. */
  readonly turnSilentAfterSeconds: number;
  /** The same, while a tool runs. */
  readonly turnSilentToolAfterSeconds: number;
  /**
   * Whether a paused account's resume continues the headless Threads its limit cut off (#421).
   * Off, the pause still holds their inboxes until the reset.
   */
  readonly resumeAfterUsageLimit: boolean;
  /** How long a usage limit with no reset time pauses its account (#425), before back-off. */
  readonly usageLimitFallbackSeconds: number;
}

export interface ChildLimits {
  /** How many levels below a Thread with no parent a create may place a child. */
  readonly maxChildDepth: number;
  /** How many non-archived children one Thread may have. */
  readonly maxLiveChildren: number;
}

/**
 * #1 sets the Wake budget; the idle timeout is t3code's (`ProviderSessionManager.ts:93-99`). #44
 * sets the child limits and the attention timers; #385 the turn-silent ones.
 */
export const DEFAULT_SETTINGS: DaemonSettings = {
  tui: { open: "chat", hints: true },
  wakeBudget: 20,
  headlessIdleTimeoutSeconds: 120,
  hooks: undefined,
  layouts: {},
  limits: { maxChildDepth: 4, maxLiveChildren: 8 },
  questionAttentionAfterSeconds: 600,
  requestAttentionAfterSeconds: 1800,
  turnSilentAfterSeconds: 300,
  turnSilentToolAfterSeconds: 1800,
  resumeAfterUsageLimit: true,
  usageLimitFallbackSeconds: 1800,
};

/** The workspace providers (#44, "workspace providers"). */
const WorkspaceProviderName = Schema.Literals(["shared", "git-worktree", "command"]);
type WorkspaceProviderName = typeof WorkspaceProviderName.Type;

/** Built-in `command` providers. */
export const WorkspacePreset = Schema.Literals(["wt"]);
export type WorkspacePreset = typeof WorkspacePreset.Type;

/**
 * `branch_prefix`, which #750 removed: an isolated workspace's branch is its Thread's name. A
 * file that still sets it fails and says so, rather than reading as an unknown key.
 */
const GoneBranchPrefix = Schema.Unknown.check(
  Schema.makeFilter(
    () =>
      "branch_prefix is gone: an isolated workspace's branch is its Thread's name. Remove the key, and name a Thread after the branch you want, such as feat/login.",
  ),
);

/** A project file's `[workspace]` table. */
const WorkspaceTable = Schema.Struct({
  preset: Schema.optionalKey(WorkspacePreset),
  /** A shell command that creates a workspace and prints its path as its last stdout line. */
  create: Schema.optionalKey(NonEmptyString),
  /** A shell command that removes a workspace. */
  remove: Schema.optionalKey(NonEmptyString),
  /** A shell command that sets up a workspace `regent unarchive` made again at its old path. */
  restore: Schema.optionalKey(NonEmptyString),
  branch_prefix: Schema.optionalKey(GoneBranchPrefix),
  /** The ref an isolated workspace starts from, instead of its creator's HEAD. */
  base: Schema.optionalKey(NonEmptyString),
});

/** A repo's `.regent.toml`: the same keys minus commands, which only the user's config may hold. */
export const RepoFile = Schema.Struct({
  workspace_provider: Schema.optionalKey(WorkspaceProviderName),
  workspace: Schema.optionalKey(
    Schema.Struct({
      preset: Schema.optionalKey(WorkspacePreset),
      branch_prefix: Schema.optionalKey(GoneBranchPrefix),
      base: Schema.optionalKey(NonEmptyString),
    }),
  ),
});

/** Workspace keys as one file sets them; unset keys are absent. */
export interface WorkspaceKeys {
  readonly provider?: WorkspaceProviderName;
  readonly preset?: WorkspacePreset;
  readonly create?: string;
  readonly remove?: string;
  readonly restore?: string;
  readonly base?: string;
}

const ProjectFile = Schema.Struct({
  root: NonEmptyString,
  repos: Schema.optionalKey(Schema.Array(NonEmptyString).check(Schema.isMinLength(1))),
  rex_session: Schema.optionalKey(NonEmptyString),
  /** The layout command that opens attached TUIs. Absent: the default layout, a new Rex tab. */
  layout: Schema.optionalKey(LayoutValue),
  defaults: Schema.optionalKey(
    Schema.Struct({
      harness: Schema.optionalKey(BuiltInHarnessName),
      model: Schema.optionalKey(NonEmptyString),
      /** Checked against the harness of each Thread it reaches (#808). */
      effort: Schema.optionalKey(NonEmptyString),
      permission_mode: Schema.optionalKey(PermissionMode),
    }),
  ),
  /** Read entry by entry, as `config.toml`'s, by `../hooks/hookConfig.ts`. */
  hooks: Schema.optionalKey(Schema.Unknown),
  /** The role a create starts from when it names none. */
  default_role: Schema.optionalKey(Schema.String.check(Schema.isPattern(NAME_PATTERN))),
  max_child_depth: Schema.optionalKey(PositiveInt),
  max_live_children: Schema.optionalKey(PositiveInt),
  /** How isolated workspaces are made (#44, "workspace providers"). */
  workspace_provider: Schema.optionalKey(WorkspaceProviderName),
  workspace: Schema.optionalKey(WorkspaceTable),
  /**
   * `[roles.<name>]` tables. Each is decoded when its role is resolved, so a bad one disables
   * only that role, not the project (`../roles/Roles.ts`).
   */
  roles: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export interface Project {
  readonly name: string;
  readonly file: string;
  /** The project's directory, absolute and with symlinks resolved. Shared workspaces are here. */
  readonly root: string;
  /** Repo directories, absolute. A single-repo project has its root as its one repo. */
  readonly repos: ReadonlyArray<string>;
  readonly rexSession: string;
  /** The layout command, or undefined for the default layout (a new Rex tab). */
  readonly layout: ReadonlyArray<string> | undefined;
  readonly defaults: {
    readonly harness: HarnessName | undefined;
    readonly model: string | undefined;
    readonly effort: string | undefined;
    readonly permissionMode: PermissionMode | undefined;
  };
  /** The role a create starts from when it names none, or undefined for `general`. */
  readonly defaultRole: string | undefined;
  /** The project's own limits, each undefined unless the file sets it. */
  readonly limits: Partial<ChildLimits>;
  /** The `[hooks]` table as written. */
  readonly hooks: unknown;
  /** The `[roles.<name>]` tables, undecoded. */
  readonly roleTables: Readonly<Record<string, unknown>>;
  /**
   * The file's workspace keys: `workspace_provider` and the `[workspace]` table. A repo's
   * `.regent.toml` fills in the keys this leaves unset (`../workspaces/workspaceConfig.ts`).
   */
  readonly workspace: WorkspaceKeys;
}

/** A project file too broken to use. Its `root` is kept when readable, so its directory still names it. */
export interface DisabledProject extends ConfigProblem {
  readonly project: string;
  readonly root: string | undefined;
}

export interface LoadedConfig {
  readonly configDir: string;
  readonly settings: DaemonSettings | ConfigProblem;
  readonly projects: ReadonlyArray<Project>;
  /** One per disabled project file. */
  readonly projectProblems: ReadonlyArray<DisabledProject>;
}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();
const decodeOptions = { errors: "all", onExcessProperty: "error" } as const;

export const readToml = (
  file: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; problem: ConfigProblem } => {
  let text: string;
  try {
    text = NodeFS.readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, problem: { file, problem: `cannot be read (${String(error)})` } };
  }
  return parseToml(file, text);
};

const parseToml = (file: string, text: string): ReturnType<typeof readToml> => {
  try {
    return { ok: true, value: Toml.parse(text) };
  } catch (error) {
    if (error instanceof Toml.TomlError) {
      const reason = error.message.split("\n")[0]!.replace(/^Invalid TOML document: /, "");
      return {
        ok: false,
        problem: { file, problem: `line ${error.line}, column ${error.column}: ${reason}` },
      };
    }
    return { ok: false, problem: { file, problem: `is not valid TOML (${String(error)})` } };
  }
};

/** Decodes TOML data, returning the first issue as a problem with its dotted key. */
export const decode = <A>(
  schema: Schema.Codec<A, any, never, never>,
  file: string,
  value: unknown,
): { readonly ok: true; readonly value: A } | { readonly ok: false; problem: ConfigProblem } => {
  const exit = Schema.decodeUnknownExit(schema)(value, decodeOptions);
  if (exit._tag === "Success") return { ok: true, value: exit.value };
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  const issue =
    failure !== undefined && Schema.isSchemaError(failure.error)
      ? formatIssues(failure.error.issue).issues[0]
      : undefined;
  if (issue === undefined) return { ok: false, problem: { file, problem: "is not valid" } };
  const key = (issue.path ?? []).map(String).join(".");
  return {
    ok: false,
    problem: key === "" ? { file, problem: issue.message } : { file, key, problem: issue.message },
  };
};

export const expandHome = (path: string, home?: string): string =>
  path === "~" || path.startsWith("~/")
    ? NodePath.join(home ?? NodeOS.homedir(), path.slice(1))
    : path;

/** The path a `layout` runs, `~` expanded, or undefined for a command PATH finds. */
export const layoutPath = (
  value: string | ReadonlyArray<string>,
  home?: string,
): string | undefined => {
  if (typeof value === "string") return expandHome(value, home);
  const program = value[0]!;
  return program.includes("/") || program.startsWith("~") ? expandHome(program, home) : undefined;
};

/**
 * A `layout` value as an argv, its path resolved against `base`, whether or not it exists. A
 * missing script fails when it runs, as a hook's does.
 */
const commandArgv = (
  value: string | ReadonlyArray<string>,
  base: string,
  home?: string,
): ReadonlyArray<string> => {
  const program = layoutPath(value, home);
  if (program === undefined) return value as ReadonlyArray<string>;
  return [NodePath.resolve(base, program), ...(typeof value === "string" ? [] : value.slice(1))];
};

/**
 * A `layout` value as the argv a layout runs (ADR-0013). A string is a script path. In an argv,
 * a first element with a `/` or a leading `~` is a path too; otherwise PATH finds it. A path
 * is absolute, `~/`, or relative to `root`, and must exist.
 */
export const resolveLayout = (
  value: string | ReadonlyArray<string>,
  root: string,
  home?: string,
): { readonly argv: ReadonlyArray<string> } | { readonly problem: string } => {
  const argv = commandArgv(value, root, home);
  return layoutPath(value, home) === undefined || NodeFS.existsSync(argv[0]!)
    ? { argv }
    : { problem: `${argv[0]} does not exist` };
};

export const settingsFile = (configDir: string) => NodePath.join(configDir, "config.toml");

export const loadSettings = (configDir: string, home?: string): DaemonSettings | ConfigProblem => {
  const file = settingsFile(configDir);
  if (!NodeFS.existsSync(file)) return DEFAULT_SETTINGS;
  return settingsFrom(configDir, readToml(file), home);
};

/** Fleet events only need settings. Compare contents so even same-size edits on
 * coarse-timestamp filesystems are visible. Keep just this Daemon's last file. */
export const settingsReader = (configDir: string) => {
  const file = settingsFile(configDir);
  let previous: { text: string; settings: DaemonSettings | ConfigProblem } | undefined;
  return () => {
    if (!NodeFS.existsSync(file)) return DEFAULT_SETTINGS;
    let text: string;
    try {
      text = NodeFS.readFileSync(file, "utf8");
    } catch {
      return loadSettings(configDir);
    }
    if (previous?.text !== text) previous = { text, settings: parseSettings(configDir, text) };
    return previous.settings;
  };
};

/** The settings `config.toml` would give if it held `text`. */
export const parseSettings = (configDir: string, text: string): DaemonSettings | ConfigProblem =>
  settingsFrom(configDir, parseToml(settingsFile(configDir), text));

const settingsFrom = (
  configDir: string,
  parsed: ReturnType<typeof readToml>,
  home?: string,
): DaemonSettings | ConfigProblem => {
  const file = settingsFile(configDir);
  if (!parsed.ok) return parsed.problem;
  const decoded = decode(SettingsFile, file, parsed.value);
  if (!decoded.ok) return decoded.problem;
  const tui = decoded.value.tui;
  return {
    tui: {
      open: tui?.open ?? DEFAULT_SETTINGS.tui.open,
      ...(tui?.click === undefined ? {} : { click: tui.click }),
      hints: tui?.hints ?? DEFAULT_SETTINGS.tui.hints,
      ...(tui?.editor === undefined
        ? {}
        : {
            editor: commandArgv(
              typeof tui.editor === "string" ? shellWords(tui.editor)! : tui.editor,
              configDir,
              home,
            ),
          }),
      ...(tui?.chat_enter === undefined
        ? {}
        : { chatEnter: commandArgv(tui.chat_enter, configDir, home) }),
      ...(tui?.chat_leave === undefined
        ? {}
        : { chatLeave: commandArgv(tui.chat_leave, configDir, home) }),
      ...(tui?.colors === undefined ? {} : { colors: tui.colors }),
    },
    wakeBudget: decoded.value.wake_budget ?? DEFAULT_SETTINGS.wakeBudget,
    headlessIdleTimeoutSeconds:
      decoded.value.headless_idle_timeout_seconds ?? DEFAULT_SETTINGS.headlessIdleTimeoutSeconds,
    hooks: decoded.value.hooks,
    layouts: Object.fromEntries(
      Object.entries(decoded.value.layouts ?? {}).map(([name, value]) => [
        name,
        commandArgv(value, configDir, home),
      ]),
    ),
    limits: {
      maxChildDepth: decoded.value.max_child_depth ?? DEFAULT_SETTINGS.limits.maxChildDepth,
      maxLiveChildren: decoded.value.max_live_children ?? DEFAULT_SETTINGS.limits.maxLiveChildren,
    },
    questionAttentionAfterSeconds:
      decoded.value.question_attention_after_seconds ??
      DEFAULT_SETTINGS.questionAttentionAfterSeconds,
    requestAttentionAfterSeconds:
      decoded.value.request_attention_after_seconds ??
      DEFAULT_SETTINGS.requestAttentionAfterSeconds,
    turnSilentAfterSeconds:
      decoded.value.turn_silent_after_seconds ?? DEFAULT_SETTINGS.turnSilentAfterSeconds,
    turnSilentToolAfterSeconds:
      decoded.value.turn_silent_tool_after_seconds ?? DEFAULT_SETTINGS.turnSilentToolAfterSeconds,
    resumeAfterUsageLimit:
      decoded.value.resume_after_usage_limit ?? DEFAULT_SETTINGS.resumeAfterUsageLimit,
    usageLimitFallbackSeconds:
      decoded.value.usage_limit_fallback_seconds ?? DEFAULT_SETTINGS.usageLimitFallbackSeconds,
  };
};

/** `path` with symlinks resolved, if it names an existing directory. */
export const realDirectory = (path: string): string | undefined => {
  try {
    const real = NodeFS.realpathSync(path);
    return NodeFS.statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
};

/** The `root` of a project file that failed to decode, if it still names a directory. */
const salvageRoot = (value: unknown, home?: string): string | undefined => {
  if (typeof value !== "object" || value === null || !("root" in value)) return undefined;
  if (typeof value.root !== "string") return undefined;
  const path = expandHome(value.root, home);
  return NodePath.isAbsolute(path) ? realDirectory(path) : undefined;
};

const loadProject = (name: string, file: string, home?: string): Project | DisabledProject => {
  const disabled = (problem: ConfigProblem, root?: string): DisabledProject => ({
    ...problem,
    project: name,
    root,
  });
  if (!NAME_PATTERN.test(name)) {
    return disabled({
      file,
      problem: `"${name}" is not a valid project name. Name the file with letters, digits, ".", "_", and "-", starting with a letter or digit.`,
    });
  }
  const parsed = readToml(file);
  if (!parsed.ok) return disabled(parsed.problem);
  const decoded = decode(ProjectFile, file, parsed.value);
  if (!decoded.ok) return disabled(decoded.problem, salvageRoot(parsed.value, home));
  const value = decoded.value;
  const rootPath = expandHome(value.root, home);
  if (!NodePath.isAbsolute(rootPath)) {
    return disabled({
      file,
      key: "root",
      problem: `must be an absolute path or start with ~/, got "${value.root}"`,
    });
  }
  const root = realDirectory(rootPath);
  if (root === undefined) {
    return disabled({ file, key: "root", problem: `${rootPath} is not an existing directory` });
  }
  const repos: Array<string> = [];
  for (const [index, repo] of (value.repos ?? ["."]).entries()) {
    const path = NodePath.resolve(root, expandHome(repo, home));
    const real = realDirectory(path);
    if (real === undefined) {
      return disabled(
        { file, key: `repos.${index}`, problem: `${path} is not an existing directory` },
        root,
      );
    }
    repos.push(real);
  }
  let layout: ReadonlyArray<string> | undefined;
  if (value.layout !== undefined) {
    const resolved = resolveLayout(value.layout, root, home);
    if ("problem" in resolved) {
      return disabled({ file, key: "layout", problem: resolved.problem }, root);
    }
    layout = resolved.argv;
  }
  return {
    name,
    file,
    root,
    repos,
    rexSession: value.rex_session ?? name,
    layout,
    defaults: {
      harness: value.defaults?.harness,
      model: value.defaults?.model,
      effort: value.defaults?.effort,
      permissionMode: value.defaults?.permission_mode,
    },
    defaultRole: value.default_role,
    limits: {
      ...(value.max_child_depth === undefined ? {} : { maxChildDepth: value.max_child_depth }),
      ...(value.max_live_children === undefined
        ? {}
        : { maxLiveChildren: value.max_live_children }),
    },
    hooks: value.hooks,
    roleTables: value.roles ?? {},
    workspace: {
      ...(value.workspace_provider === undefined ? {} : { provider: value.workspace_provider }),
      ...(value.workspace?.preset === undefined ? {} : { preset: value.workspace.preset }),
      ...(value.workspace?.create === undefined ? {} : { create: value.workspace.create }),
      ...(value.workspace?.remove === undefined ? {} : { remove: value.workspace.remove }),
      ...(value.workspace?.restore === undefined ? {} : { restore: value.workspace.restore }),
      ...(value.workspace?.base === undefined ? {} : { base: value.workspace.base }),
    },
  };
};

const isDisabled = (value: Project | DisabledProject): value is DisabledProject =>
  "problem" in value;

/** Reads every config file. Never fails: problems are returned for the caller to scope. */
export const load = (configDir: string, home?: string): LoadedConfig => {
  const projectsDir = NodePath.join(configDir, "projects");
  let entries: Array<string> = [];
  try {
    entries = NodeFS.readdirSync(projectsDir).filter((entry) => entry.endsWith(".toml"));
  } catch {
    // No projects declared yet.
  }
  const projects: Array<Project> = [];
  const projectProblems: Array<DisabledProject> = [];
  for (const entry of entries.toSorted()) {
    const loaded = loadProject(
      entry.slice(0, -".toml".length),
      NodePath.join(projectsDir, entry),
      home,
    );
    if (isDisabled(loaded)) projectProblems.push(loaded);
    else projects.push(loaded);
  }
  return { configDir, settings: loadSettings(configDir, home), projects, projectProblems };
};

/** Whether `candidate` is `root` or a path below it. */
export const contains = (root: string, candidate: string) => {
  const relative = NodePath.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

/**
 * The name of the project whose directory holds `cwd`; the deepest root wins. Follows t3code
 * `apps/server/src/cli/thread.ts:358-425` `resolveProject` (commit 73c1866), comparing real
 * paths. A repo outside the root also counts, so a multi-repo project is found from any of
 * its repos. A disabled project still claims its directory, so a command run there is
 * scoped to it and refused, never widened to every project.
 *
 * Outside them, a git worktree of a declared repo, such as an isolated workspace, belongs to
 * that repo's project (ADR-0016); any other directory is in no project.
 */
export const projectNameAt = (config: LoadedConfig, cwd: string): string | undefined => {
  const target = realDirectory(cwd) ?? NodePath.resolve(cwd);
  return deepestClaim(config, target) ?? worktreeProjectAt(config, target);
};

const deepestClaim = (config: LoadedConfig, target: string): string | undefined => {
  const claims = [
    ...config.projects.flatMap((project) =>
      [project.root, ...project.repos].map((directory) => ({ name: project.name, directory })),
    ),
    ...config.projectProblems.flatMap((problem) =>
      problem.root === undefined ? [] : [{ name: problem.project, directory: problem.root }],
    ),
  ];
  let best: { readonly name: string; readonly depth: number } | undefined;
  for (const { name, directory } of claims) {
    if (contains(directory, target) && (best === undefined || directory.length > best.depth)) {
      best = { name, depth: directory.length };
    }
  }
  return best?.name;
};

/**
 * The project that holds `directory`'s place in another checkout of its repository, as t3code's
 * `resolveProject` maps a worktree (`apps/server/src/cli/thread.ts`, commit ab091df). git runs
 * only here, outside every project's directories. Deviation: where t3code refuses a path that
 * several projects claim, the deepest claim wins, as it does for a plain directory.
 */
const worktreeProjectAt = (config: LoadedConfig, directory: string): string | undefined => {
  if (config.projects.length === 0 && config.projectProblems.length === 0) return undefined;
  const checkouts = checkoutsOf(directory).map((checkout) => realDirectory(checkout) ?? checkout);
  const own = checkouts
    .filter((checkout) => contains(checkout, directory))
    .toSorted((a, b) => b.length - a.length)[0];
  if (own === undefined) return undefined;
  const relative = NodePath.relative(own, directory);
  for (const checkout of checkouts) {
    if (checkout === own) continue;
    const found = deepestClaim(config, NodePath.join(checkout, relative));
    if (found !== undefined) return found;
  }
  return undefined;
};
