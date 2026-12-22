/**
 * `regent project add`, `regent project list`, and `regent init` (#478): declare a project without
 * writing its file by hand, see every project and whether it loads, and set up a first run in one
 * command. See `../config/projectFile.ts` for the prior art.
 *
 * `regent project rm` and `regent project rename` (#487): the daemon decides and moves the
 * Threads; this process moves the project's file, at the path the daemon names, so both work in
 * the daemon's config directory.
 *
 * `init` asks its questions with `effect/cli`'s `Prompt`, as t3code's `uninstall` and `up` do
 * (`apps/server/src/cli/uninstall.ts`), and only when stdin and stdout are both a terminal
 * (`binCli.ts`'s `interactive`). Without one, it takes every default, so an agent's shell, CI, or
 * piped stdin never waits on a question.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Names paths for projectFile.ts, whose config reads are synchronous, and moves a project's file, as a user would by hand.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Config from "../config/Config.ts";
import {
  detectRoot,
  nestingNotes,
  type ProjectDefaults,
  projectNameProblem,
  projectWithRoot,
  rootProblem,
  tildeForm,
  typedDirectory,
  writeProjectFile,
} from "../config/projectFile.ts";
import { runDoctor } from "../doctor/doctor.ts";
import { type DoctorHost, findOnPath, runCommand } from "../doctor/probe.ts";
import { BUILT_IN_HARNESS_NAMES, BUILT_IN_HARNESSES } from "../harness/builtIn.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { ProjectRemove, ProjectRename } from "../projects/operations.ts";
import { counted, PermissionMode } from "../threads/vocabulary.ts";
import { CliHost, refuseInHookShell } from "./CliHost.ts";
import { cliDoctorHost, printReport } from "./doctor.ts";
import { ExitCode, jsonFlag, printJson } from "./output.ts";
import { table, withDaemon } from "./threads.ts";

const CONFIG_FILES_PAGE = "https://regent.benswanson.dev/reference/config";

/** A project `project add` or `init` will not declare, and why. Nothing was written. */
class ProjectRefused extends Schema.TaggedError<ProjectRefused>()("ProjectRefused", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** The user quit one of `init`'s questions. */
class InitStopped extends Schema.TaggedError<InitStopped>()("InitStopped", {}) {
  override get message(): string {
    return "Stopped. What init had done before this question stays done.";
  }
}

const dirArgument = Argument.String("dir").pipe(
  Argument.withDescription(
    "The project's directory, taken as given. Defaults to the git repository holding this one (a linked worktree's main checkout), or, outside git, this directory.",
  ),
  Argument.optional,
);

const projectFlags = {
  dir: dirArgument,
  name: Flag.String("name").pipe(
    Flag.withDescription("The project's name. Defaults to the directory's name."),
    Flag.optional,
  ),
  harness: Flag.Literals("harness", BUILT_IN_HARNESS_NAMES).pipe(
    Flag.withDescription("The harness new Threads use, as `defaults.harness`. Not set by default."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("The model new Threads use, as `defaults.model`. Not set by default."),
    Flag.optional,
  ),
  permissionMode: Flag.Literals("permission-mode", PermissionMode.literals).pipe(
    Flag.withDescription(
      "The permission mode new Threads use, as `defaults.permission_mode`. Not set by default.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
};

/** Where the project commands read and write, from the CLI host. */
const projectHost = Effect.gen(function* () {
  const host = yield* CliHost;
  return {
    configDir: Config.defaultConfigDir(host.env),
    env: host.env,
    // As `NodeOS.homedir()` reads it, but from the host's environment.
    home: host.env["HOME"] ?? NodeOS.homedir(),
    cwd: host.cwd,
    interactive: host.interactive,
  };
});
type ProjectHost = Effect.Success<typeof projectHost>;

/** The root a project would take: `[dir]` as given, else the one found from the cwd. */
const chosenRoot = (host: ProjectHost, dir: Option.Option<string>) =>
  Option.match(dir, {
    onNone: () => detectRoot(host.cwd, host.env),
    onSome: (typed) => {
      const real = typedDirectory(typed, host.cwd, host.home);
      return real === undefined
        ? Effect.fail(new ProjectRefused({ reason: `${typed} is not an existing directory.` }))
        : Effect.succeed({ dir: real, worktree: undefined });
    },
  });

const worktreeNote = (host: ProjectHost, root: { dir: string; worktree?: string | undefined }) =>
  root.worktree === undefined
    ? []
    : [
        `${tildeForm(root.worktree, host.home)} is a worktree, so its main checkout ${tildeForm(root.dir, host.home)} is the project's root. Threads in any of its worktrees belong to that project.`,
      ];

interface AddedProject {
  readonly name: string;
  readonly file: string;
  readonly root: string;
  readonly defaults: ProjectDefaults;
  readonly notes: ReadonlyArray<string>;
}

/** Declares the project, or refuses it with nothing written. */
const addProject = Effect.fn("cli/project.addProject")(function* (
  host: ProjectHost,
  project: { readonly name: string; readonly root: string; readonly defaults: ProjectDefaults },
) {
  const config = Config.load(host.configDir, host.home);
  const problem =
    rootProblem(config, project.root, host.home) ?? projectNameProblem(config, project.name);
  if (problem !== undefined) return yield* new ProjectRefused({ reason: problem });
  const notes = nestingNotes(config, project.name, project.root);
  const file = yield* Effect.try({
    try: () => writeProjectFile(host.configDir, host.home, project),
    catch: (error) =>
      new ProjectRefused({
        reason: `Could not write the project file: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
  return { ...project, file, notes } satisfies AddedProject;
});

const addedLines = (host: ProjectHost, added: AddedProject) => [
  ...added.notes,
  `Added project ${added.name} at ${tildeForm(added.root, host.home)}: wrote ${added.file}.`,
  `Edit that file for its other repos, workspace settings, and layout. Config files lists every key: ${CONFIG_FILES_PAGE}`,
];

const defaultsOf = (flags: {
  readonly harness: Option.Option<string>;
  readonly model: Option.Option<string>;
  readonly permissionMode: Option.Option<PermissionMode>;
}): ProjectDefaults => ({
  ...Option.match(flags.harness, { onNone: () => ({}), onSome: (harness) => ({ harness }) }),
  ...Option.match(flags.model, { onNone: () => ({}), onSome: (model) => ({ model }) }),
  ...Option.match(flags.permissionMode, {
    onNone: () => ({}),
    onSome: (permission_mode) => ({ permission_mode }),
  }),
});

const addCommand = Command.make("add", projectFlags).pipe(
  Command.withDescription(
    "Declare a project: write `projects/<name>.toml` with its root and any defaults given, and print its path. It refuses a name that exists, a root another project already has, and your home directory or `/` as a root. Edit the file for everything else.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      yield* refuseInHookShell("declare a project");
      const host = yield* projectHost;
      const root = yield* chosenRoot(host, flags.dir);
      const added = yield* addProject(host, {
        name: Option.getOrElse(flags.name, () => NodePath.basename(root.dir)),
        root: root.dir,
        defaults: defaultsOf(flags),
      });
      if (flags.json) {
        return yield* printJson({
          ...added,
          ...(root.worktree === undefined ? {} : { worktree: root.worktree }),
        });
      }
      yield* Console.log([...worktreeNote(host, root), ...addedLines(host, added)].join("\n"));
    }),
  ),
);

const listCommand = Command.make("list", { json: jsonFlag }).pipe(
  Command.withDescription(
    "List every project, sorted by name, with its root, its number of repos when more than one, and whether it loads. A project with a bad file is listed as disabled, with the file, key, and problem.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const host = yield* projectHost;
      const config = Config.load(host.configDir, host.home);
      const entries = [
        ...config.projects.map((project) => ({ ...project, status: "ok" as const })),
        ...config.projectProblems.map(({ project, root, ...problem }) => ({
          name: project,
          file: problem.file,
          root,
          status: "disabled" as const,
          problem,
        })),
      ].toSorted((a, b) => a.name.localeCompare(b.name));
      if (json) return yield* printJson({ projects: entries });
      if (entries.length === 0) {
        return yield* Console.log(
          `No projects in ${NodePath.join(host.configDir, "projects")}. Declare one with \`regent project add\`.`,
        );
      }
      yield* Console.log(
        table([
          ["NAME", "ROOT", "REPOS", "STATUS"],
          ...entries.map((entry) => [
            entry.name,
            entry.root === undefined ? "-" : tildeForm(entry.root, host.home),
            entry.status === "ok" && entry.repos.length > 1 ? String(entry.repos.length) : "",
            entry.status === "ok" ? "ok" : `disabled: ${Config.formatProblem(entry.problem)}`,
          ]),
        ]),
      );
    }),
  ),
);

/** A project file the CLI could not move. */
class ProjectFileNotMoved extends Schema.TaggedError<ProjectFileNotMoved>()("ProjectFileNotMoved", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const projectName = Argument.String("project").pipe(
  Argument.withDescription("The project's name, as its file under projects/ has it."),
);

/** Moves a file without replacing one already at `to`, and leaves `from` as it was on failure. */
const moveFile = (from: string, to: string) =>
  Effect.try({
    try: () => {
      NodeFS.linkSync(from, to);
      try {
        NodeFS.unlinkSync(from);
      } catch (error) {
        NodeFS.unlinkSync(to);
        throw error;
      }
    },
    catch: (error) => String(error),
  });

const renameCommand = Command.make("rename", {
  project: projectName,
  name: Argument.String("new-name").pipe(Argument.withDescription("The project's new name.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Rename a project: move its file under projects/, and every Thread that records it, archived ones included. Its directory, workspaces, and branches stay. If you renamed the file by hand, this moves the Threads that stayed under the old name.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      refuseInHookShell("rename a project"),
      withDaemon((daemon) =>
        Effect.gen(function* () {
          const renamed = yield* daemon.dispatch(ProjectRename, {
            from: flags.project,
            to: flags.name,
          });
          const threads = counted(renamed.movedThreads, "Thread");
          if (renamed.file !== null) {
            const { from, to } = renamed.file;
            // If the file stays, move the Threads back, so it still names them.
            yield* moveFile(from, to).pipe(
              Effect.catch((failure) =>
                daemon.dispatch(ProjectRename, { from: renamed.to, to: renamed.from }).pipe(
                  Effect.andThen(
                    new ProjectFileNotMoved({
                      reason: `Could not move ${from} to ${to}: ${failure}. Project ${renamed.from} and its Threads are unchanged.`,
                    }),
                  ),
                ),
              ),
            );
          }
          if (flags.json) return yield* printJson(renamed);
          yield* Console.log(
            renamed.file === null
              ? `Moved ${threads} from project ${renamed.from} to ${renamed.to}, whose file already declares it.`
              : `Renamed project ${renamed.from} to ${renamed.to}: moved ${renamed.file.from} to ${renamed.file.to}, and ${threads}.`,
          );
        }),
      ),
    ),
  ),
);

const rmCommand = Command.make("rm", { project: projectName, json: jsonFlag }).pipe(
  Command.withDescription(
    "Remove a project once its Threads are archived: move its file to <name>.toml.removed, which Regent does not read. Archived Threads keep its name, and come back if you declare it again.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      refuseInHookShell("remove a project"),
      withDaemon((daemon) =>
        Effect.gen(function* () {
          const removed = yield* daemon.dispatch(ProjectRemove, { project: flags.project });
          const { from, to } = removed.file;
          yield* Effect.try({
            try: () => NodeFS.renameSync(from, to),
            catch: (error) =>
              new ProjectFileNotMoved({ reason: `Could not move ${from}: ${String(error)}` }),
          });
          if (flags.json) return yield* printJson(removed);
          yield* Console.log(
            [
              `Removed project ${removed.project}: moved ${from} to ${to}.`,
              ...(removed.archivedThreads === 0
                ? []
                : [
                    `Its ${counted(removed.archivedThreads, "archived Thread")} still ${removed.archivedThreads === 1 ? "records" : "record"} ${removed.project}, and ${removed.archivedThreads === 1 ? "comes" : "come"} back if you declare it again.`,
                  ]),
            ].join(" "),
          );
        }),
      ),
    ),
  ),
);

export const projectCommand = Command.make("project").pipe(
  Command.withDescription("Declare, list, remove, and rename projects."),
  Command.withSubcommands([addCommand, listCommand, rmCommand, renameCommand]),
);

// ---------------------------------------------------------------------------------------------
// regent init

/** A question, or the user quitting it. */
const ask = <A>(prompt: Prompt.Prompt<A>) =>
  Prompt.run(prompt).pipe(Effect.catchTags({ QuitError: () => Effect.fail(new InitStopped()) }));

const PLUGIN_INSTALL_TIMEOUT = Duration.minutes(2);

type PluginStep =
  | { readonly outcome: "skipped" | "no-claude" | "present" }
  | { readonly outcome: "manual"; readonly fix: string }
  | { readonly outcome: "declined" | "installed"; readonly command: string }
  | { readonly outcome: "failed"; readonly command: string; readonly detail: string };

/**
 * Installs Regent's Claude plugin with the `command` of doctor's failing `claude-plugin` check,
 * when Claude Code is on PATH. A failure with no `command` gets its fix printed, as doctor prints
 * it: `fix` is text for a person, never run. A lagging plugin fails other checks, which init
 * leaves to doctor's report.
 */
export const pluginStep = Effect.fn("cli/project.pluginStep")(function* (
  doctorHost: DoctorHost,
  interactive: boolean,
  say: (line: string) => Effect.Effect<void>,
  harnesses: ReadonlyArray<HarnessDefinition> = BUILT_IN_HARNESSES,
) {
  const claude = harnesses.find((harness) => harness.name === "claude");
  if (claude === undefined || findOnPath("claude", doctorHost.env) === undefined) {
    return { outcome: "no-claude" } satisfies PluginStep;
  }
  const checks = yield* claude.doctor.checks(doctorHost);
  const check = checks.find((candidate) => candidate.id === "claude-plugin");
  if (check === undefined || check.status !== "fail") {
    return { outcome: "present" } satisfies PluginStep;
  }
  if (check.command === undefined) {
    const fix = check.fix ?? check.summary;
    yield* say(`Regent's Claude plugin needs a fix that init does not run: ${fix}`);
    return { outcome: "manual", fix } satisfies PluginStep;
  }
  const command = check.command;
  if (interactive) {
    const install = yield* ask(
      Prompt.Confirm({
        message: "Install Regent's Claude plugin into Claude Code?",
        initial: true,
      }),
    );
    if (!install) {
      yield* say(`Left Regent's Claude plugin uninstalled. To install it later, run: ${command}`);
      return { outcome: "declined", command } satisfies PluginStep;
    }
  }
  yield* say(`Installing Regent's Claude plugin: ${command}`);
  const run = yield* runCommand(doctorHost, "/bin/sh", ["-c", command], PLUGIN_INSTALL_TIMEOUT);
  if (run._tag === "Ran" && run.code === 0) {
    return { outcome: "installed", command } satisfies PluginStep;
  }
  const detail =
    run._tag === "Ran"
      ? `exited with code ${run.code}${run.output.trim() === "" ? "" : `:\n${run.output.trim()}`}`
      : run._tag === "TimedOut"
        ? `did not finish within ${Duration.format(PLUGIN_INSTALL_TIMEOUT)}`
        : run._tag === "Failed"
          ? `could not be run: ${run.detail}`
          : "could not be run: /bin/sh is missing";
  yield* say(`The plugin install ${detail}`);
  return { outcome: "failed", command, detail } satisfies PluginStep;
});

const harnessesOnPath = (env: DoctorHost["env"]) =>
  BUILT_IN_HARNESS_NAMES.filter((name) => findOnPath(name, env) !== undefined);

export const initCommand = Command.make("init", {
  ...projectFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Take every default without asking, as init does when stdin or stdout is not a terminal. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  noPlugin: Flag.Boolean("no-plugin").pipe(
    Flag.withDescription(
      "Skip installing Regent's Claude plugin. Off by default: init installs it when Claude Code is on PATH and the plugin is missing.",
    ),
    Flag.withDefault(false),
    Flag.withoutNegation,
  ),
}).pipe(
  Command.withDescription(
    "Set up Regent for a first run: declare the project here (as `project add` does, asking for anything no flag gave when run in a terminal), install Regent's Claude plugin if it is missing, then print `regent doctor`'s report and exit as it does. Run again, it keeps a project that already has this root.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      yield* refuseInHookShell("set up Regent");
      const host = yield* projectHost;
      const doctorHost = yield* cliDoctorHost;
      const interactive = host.interactive && !flags.yes && !flags.json;
      const say = (line: string) => (flags.json ? Effect.void : Console.log(line));

      let root = yield* chosenRoot(host, flags.dir);
      for (const line of worktreeNote(host, root)) yield* say(line);
      if (interactive && Option.isNone(flags.dir)) {
        const take = yield* ask(
          Prompt.Confirm({
            message: `Add ${tildeForm(root.dir, host.home)} as a project?`,
            initial: true,
          }),
        );
        if (!take) {
          const typed = yield* ask(
            Prompt.String({
              message: "The project's directory",
              validate: (value) =>
                typedDirectory(value.trim(), host.cwd, host.home) === undefined
                  ? Effect.fail(`${value.trim()} is not an existing directory.`)
                  : Effect.succeed(value.trim()),
            }),
          );
          root = { dir: typedDirectory(typed, host.cwd, host.home)!, worktree: undefined };
        }
      }

      const existing = projectWithRoot(Config.load(host.configDir, host.home), root.dir);
      let project:
        | { readonly outcome: "existing"; readonly name: string }
        | ({ readonly outcome: "added" } & AddedProject);
      if (existing !== undefined) {
        yield* say(
          `${tildeForm(root.dir, host.home)} is already project ${existing}; left its file as is.`,
        );
        project = { outcome: "existing", name: existing };
      } else {
        const config = Config.load(host.configDir, host.home);
        const basename = NodePath.basename(root.dir);
        const name = Option.isSome(flags.name)
          ? flags.name.value
          : interactive
            ? yield* ask(
                Prompt.String({
                  message: "Project name",
                  default: basename,
                  // The answer starts as the default; one cleared to blank takes the default too.
                  validate: (value) => {
                    const typed = value.trim() === "" ? basename : value.trim();
                    const problem = projectNameProblem(config, typed);
                    return problem === undefined ? Effect.succeed(typed) : Effect.fail(problem);
                  },
                }),
              )
            : basename;
        const installed = harnessesOnPath(doctorHost.env);
        const harness = Option.isSome(flags.harness)
          ? flags.harness
          : interactive && installed.length > 0
            ? Option.fromUndefinedOr(
                yield* ask(
                  Prompt.Select<string | undefined>({
                    message: "Default harness for new Threads",
                    choices: [
                      { title: "none", value: undefined, description: "Regent's default" },
                      ...installed.map((name) => ({ title: name, value: name })),
                    ],
                  }),
                ),
              )
            : Option.none();
        const model = Option.isSome(flags.model)
          ? flags.model
          : interactive
            ? Option.liftPredicate(
                (yield* ask(
                  Prompt.String({ message: "Default model (blank for the harness's own)" }),
                )).trim(),
                (typed) => typed !== "",
              )
            : Option.none();
        const added = yield* addProject(host, {
          name,
          root: root.dir,
          defaults: defaultsOf({ harness, model, permissionMode: flags.permissionMode }),
        });
        for (const line of addedLines(host, added)) yield* say(line);
        project = { outcome: "added", ...added };
      }

      const plugin: PluginStep = !flags.noPlugin
        ? yield* pluginStep(doctorHost, interactive, say)
        : { outcome: "skipped" };
      const report = yield* runDoctor(doctorHost);
      if (flags.json) {
        yield* printJson({ project, plugin, doctor: report });
        if (!report.ok) return yield* new ExitCode({ code: 1 });
        return;
      }
      yield* Console.log("");
      yield* printReport(report, false);
    }),
  ),
);
