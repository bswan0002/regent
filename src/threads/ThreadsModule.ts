/**
 * Projects and Thread identity (ticket #3): create, rename, and archive Threads, and read
 * them by `name`, `project/name`, or id.
 *
 * t3code has no counterpart for unique names or name resolution (prior-art comment on #1,
 * section 5), so those follow #1's "Thread record". Archive follows t3code's order
 * (`orchestration-v2/Orchestrator.ts:4704-4747`): refuse an already archived Thread, cancel
 * its unsettled effects in the same transaction, and refuse later commands on it. Stopping a
 * Headless process and refusing while Attached arrive with the Lease; cascading to Children
 * arrives with Parents. Both extend the decision, and the result already lists every Thread
 * archived, so neither changes the command's interface.
 *
 * Deviation from #1: a bare `name` outside any Project matches a live Thread of that name in
 * any Project when exactly one exists. #1 names only "`name` in the current Project", which
 * leaves this case open; an exact, unique match is not a fuzzy match.
 */
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError } from "effect/sql/SqlError";
import * as Config from "../config/Config.ts";
import { command, CommandRejected, type ModuleFactory, query } from "../engine/Module.ts";
import {
  DEFAULT_PERMISSION_MODE,
  didYouMean,
  Harness,
  isThreadId,
  nameProblem,
  PermissionMode,
  suggestionSuffix,
} from "./vocabulary.ts";

export const THREAD_CREATE = "thread.create";
export const THREAD_RENAME = "thread.rename";
export const THREAD_ARCHIVE = "thread.archive";
export const THREAD_LIST = "thread.list";
export const THREAD_SHOW = "thread.show";
export const THREAD_RESOLVE = "thread.resolve";

/** Where a command was run, so a Thread or Project can be found from it. */
const Scope = {
  /** The client's working directory. Inside a Project's directory it picks that Project. */
  cwd: Schema.optionalKey(Schema.String),
  /** A Project name. Overrides `cwd`. */
  project: Schema.optionalKey(Schema.String),
};

const CreatePayload = Schema.Struct({
  ...Scope,
  name: Schema.optionalKey(Schema.String),
  harness: Schema.optionalKey(Harness),
  model: Schema.optionalKey(Schema.String),
  permissionMode: Schema.optionalKey(PermissionMode),
});

const RenamePayload = Schema.Struct({ name: Schema.String });
const ArchivePayload = Schema.Struct({});

const ListInput = Schema.Struct({
  ...Scope,
  /** Every Project, even when `cwd` is inside one. */
  all: Schema.optionalKey(Schema.Boolean),
  /** Include archived Threads. */
  archived: Schema.optionalKey(Schema.Boolean),
});

const RefInput = Schema.Struct({ ...Scope, ref: Schema.String });

const CreatedEvent = Schema.Struct({
  threadId: Schema.String,
  project: Schema.String,
  name: Schema.String,
  harness: Harness,
  model: Schema.String,
  permissionMode: PermissionMode,
  cwd: Schema.String,
});
const RenamedEvent = Schema.Struct({ name: Schema.String });

/** What `list` prints for each Thread, and the head of what `show` prints. */
export interface ThreadView {
  readonly id: string;
  readonly name: string;
  readonly project: string;
  readonly harness: Harness;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  readonly cwd: string;
  /** Headless until Attach exists (ticket #9, #10). */
  readonly mode: "headless" | "attached";
  /** idle until the Turn ledger exists. */
  readonly turnState: "idle" | "working" | "cut-off" | "blocked-on-approval";
  /** 0 until Messages exist (ticket #4). */
  readonly inboxCount: number;
  /** The configured budget until the Wake budget is spent anywhere (ticket #7). */
  readonly wakeBudgetLeft: number;
  readonly createdAt: string;
  readonly archivedAt: string | null;
}

export interface ThreadDetail extends ThreadView {
  /** Filled in once Headless Threads start (tickets #4, #5). */
  readonly session: {
    readonly current: string | null;
    readonly superseded: ReadonlyArray<string>;
  };
  readonly lease: null;
  readonly recentTurns: ReadonlyArray<never>;
  readonly recentMessages: ReadonlyArray<never>;
}

export interface ListResult {
  /** The Project listed, or null for every Project. */
  readonly project: string | null;
  readonly threads: ReadonlyArray<ThreadView>;
  /** Config problems that disabled a Project, as "file: key: problem". */
  readonly problems: ReadonlyArray<string>;
}

interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: Harness;
  readonly model: string;
  readonly permission_mode: PermissionMode;
  readonly cwd: string;
  readonly created_at: number;
  readonly archived_at: number | null;
}

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

const toView = (row: ThreadRow, settings: Config.DaemonSettings): ThreadView => ({
  id: row.thread_id,
  name: row.name,
  project: row.project,
  harness: row.harness,
  model: row.model,
  permissionMode: row.permission_mode,
  cwd: row.cwd,
  mode: "headless",
  turnState: "idle",
  inboxCount: 0,
  wakeBudgetLeft: settings.wakeBudget,
  createdAt: new Date(row.created_at).toISOString(),
  archivedAt: row.archived_at === null ? null : new Date(row.archived_at).toISOString(),
});

const toDetail = (row: ThreadRow, settings: Config.DaemonSettings): ThreadDetail => ({
  ...toView(row, settings),
  session: { current: null, superseded: [] },
  lease: null,
  recentTurns: [],
  recentMessages: [],
});

const isConstraintOn = (error: SqlError, index: string) =>
  error.reason._tag === "UniqueViolation" && String(error.reason.cause).includes(index);

export interface ThreadsModuleOptions {
  readonly configDir: string;
}

export const makeThreadsModule = (options: ThreadsModuleOptions): ModuleFactory =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const loadConfig = Effect.sync(() => Config.load(options.configDir));

    /** The Daemon settings, or a rejection naming what is wrong with `config.toml`. */
    const settingsOf = (config: Config.LoadedConfig) =>
      "problem" in config.settings
        ? reject(`Invalid config. ${Config.formatProblem(config.settings)}`)
        : Effect.succeed(config.settings);

    const threadById = (threadId: string) =>
      sql<ThreadRow>`SELECT * FROM threads WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]),
      );

    const liveThreads = sql<ThreadRow>`SELECT * FROM threads WHERE archived_at IS NULL`;

    const liveInProject = (project: string) =>
      sql<ThreadRow>`SELECT * FROM threads WHERE archived_at IS NULL AND project = ${project}`;

    const knownProjects = (config: Config.LoadedConfig) =>
      sql<{ readonly project: string }>`SELECT DISTINCT project FROM threads`.pipe(
        Effect.map((rows) => [
          ...new Set([
            ...config.projects.map((project) => project.name),
            ...config.projectProblems.map((problem) => problem.project),
            ...rows.map((row) => row.project),
          ]),
        ]),
      );

    const unknownProject = (config: Config.LoadedConfig, name: string) =>
      knownProjects(config).pipe(
        Effect.flatMap((known) =>
          reject(
            `No Project named "${name}". Declare it in ${options.configDir}/projects/${name}.toml.${suggestionSuffix(didYouMean(name, known))}`,
          ),
        ),
      );

    /**
     * The Project a command applies to: `--project`, else the one whose directory holds the
     * client's cwd. A name with only Threads and no config is still a scope for reads.
     */
    const currentProjectName = (
      config: Config.LoadedConfig,
      scope: { readonly cwd?: string; readonly project?: string },
    ) =>
      Effect.gen(function* () {
        if (scope.project !== undefined) {
          const known = yield* knownProjects(config);
          if (!known.includes(scope.project)) return yield* unknownProject(config, scope.project);
          return scope.project;
        }
        if (scope.cwd === undefined) return undefined;
        return Config.projectAt(config, scope.cwd)?.name;
      });

    /** A Project that can take new Threads: declared, and its file valid. */
    const projectForNewThread = (
      config: Config.LoadedConfig,
      scope: { readonly cwd?: string; readonly project?: string },
    ) =>
      Effect.gen(function* () {
        const disabled = (name: string) =>
          config.projectProblems.find((problem) => problem.project === name);
        if (scope.project !== undefined) {
          const found = config.projects.find((project) => project.name === scope.project);
          if (found !== undefined) return found;
          const problem = disabled(scope.project);
          if (problem !== undefined) {
            return yield* reject(
              `Project "${scope.project}" is disabled by an invalid config file. ${Config.formatProblem(problem)}`,
            );
          }
          return yield* unknownProject(config, scope.project);
        }
        const found = scope.cwd === undefined ? undefined : Config.projectAt(config, scope.cwd);
        if (found !== undefined) return found;
        const disabledNote =
          config.projectProblems.length === 0
            ? ""
            : ` These Project files are invalid, so their Projects are disabled: ${config.projectProblems.map(Config.formatProblem).join("; ")}`;
        return yield* reject(
          `${scope.cwd ?? "This directory"} is not inside a Project's directory. Pass --project, or declare a Project in ${options.configDir}/projects/<name>.toml.${disabledNote}`,
        );
      });

    /**
     * Resolves `ref` as an exact id, then `project/name`, then `name` in the current Project
     * (#1, "Thread record"). Names match live Threads only; ids match archived ones too.
     * A miss fails with near names for the message; it never resolves to one.
     */
    const resolve = (
      config: Config.LoadedConfig,
      input: { readonly ref: string; readonly cwd?: string; readonly project?: string },
    ) =>
      Effect.gen(function* () {
        const { ref } = input;
        if (isThreadId(ref)) {
          const row = yield* threadById(ref);
          if (row === undefined) return yield* reject(`No Thread has id ${ref}.`);
          return row;
        }
        const slash = ref.indexOf("/");
        if (slash !== -1) {
          const project = ref.slice(0, slash);
          const name = ref.slice(slash + 1);
          const known = yield* knownProjects(config);
          if (!known.includes(project)) return yield* unknownProject(config, project);
          const rows = yield* liveInProject(project);
          const row = rows.find((candidate) => candidate.name === name);
          if (row !== undefined) return row;
          return yield* reject(
            `No live Thread named "${name}" in Project "${project}".${suggestionSuffix(
              didYouMean(
                ref,
                rows.map((candidate) => `${candidate.project}/${candidate.name}`),
              ),
            )}`,
          );
        }
        const current = yield* currentProjectName(config, input);
        if (current !== undefined) {
          const rows = yield* liveInProject(current);
          const row = rows.find((candidate) => candidate.name === ref);
          if (row !== undefined) return row;
          return yield* reject(
            `No live Thread named "${ref}" in Project "${current}".${suggestionSuffix(
              didYouMean(
                ref,
                rows.map((candidate) => candidate.name),
              ),
            )}`,
          );
        }
        const rows = yield* liveThreads;
        const matches = rows.filter((candidate) => candidate.name === ref);
        if (matches.length === 1) return matches[0]!;
        if (matches.length > 1) {
          return yield* reject(
            `"${ref}" names a Thread in more than one Project: ${matches.map((row) => `${row.project}/${row.name}`).join(", ")}. Use project/name.`,
          );
        }
        return yield* reject(
          `No live Thread named "${ref}" in any Project.${suggestionSuffix(
            didYouMean(
              ref,
              rows.flatMap((candidate) => [
                candidate.name,
                `${candidate.project}/${candidate.name}`,
              ]),
            ),
          )}`,
        );
      });

    const nameTaken = (project: string, name: string) =>
      reject(
        `Project "${project}" already has a live Thread named "${name}". Pick another name, or rename or archive that Thread first.`,
      );

    return {
      name: "threads",
      commands: {
        [THREAD_CREATE]: command(CreatePayload, ({ payload }, { now }) =>
          Effect.gen(function* () {
            const config = yield* loadConfig;
            const settings = yield* settingsOf(config);
            const project = yield* projectForNewThread(config, payload);
            const harness = payload.harness ?? project.defaults.harness ?? "claude";
            const model = payload.model ?? project.defaults.model;
            if (model === undefined || model.length === 0) {
              return yield* reject(
                `No model for the new Thread. Pass --model, or set defaults.model in ${project.file}.`,
              );
            }
            const permissionMode =
              payload.permissionMode ?? project.defaults.permissionMode ?? DEFAULT_PERMISSION_MODE;
            const live = yield* liveInProject(project.name);
            const taken = new Set(live.map((row) => row.name));
            let name = payload.name;
            if (name === undefined) {
              // Harness name plus the lowest free counter, until Roles name Threads.
              let counter = 1;
              while (taken.has(`${harness}-${counter}`)) counter++;
              name = `${harness}-${counter}`;
            } else {
              const problem = nameProblem(name);
              if (problem !== undefined) return yield* reject(problem);
              if (taken.has(name)) return yield* nameTaken(project.name, name);
            }
            const created = {
              threadId: NodeCrypto.randomUUID(),
              project: project.name,
              name,
              harness,
              model,
              permissionMode,
              cwd: project.root,
            };
            const row: ThreadRow = {
              thread_id: created.threadId,
              project: created.project,
              name: created.name,
              harness: created.harness,
              model: created.model,
              permission_mode: created.permissionMode,
              cwd: created.cwd,
              created_at: now,
              archived_at: null,
            };
            return {
              events: [{ type: "thread.created", payload: created }],
              result: toView(row, settings),
            };
          }),
        ),
        [THREAD_RENAME]: command(RenamePayload, ({ threadId, payload }) =>
          Effect.gen(function* () {
            const config = yield* loadConfig;
            const settings = yield* settingsOf(config);
            if (threadId === undefined) return yield* reject("Rename needs a Thread.");
            const row = yield* threadById(threadId);
            if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            if (row.archived_at !== null) {
              return yield* reject(
                `Thread ${row.project}/${row.name} (${row.thread_id}) is archived and cannot be renamed.`,
              );
            }
            const problem = nameProblem(payload.name);
            if (problem !== undefined) return yield* reject(problem);
            const live = yield* liveInProject(row.project);
            if (
              live.some((other) => other.name === payload.name && other.thread_id !== row.thread_id)
            ) {
              return yield* nameTaken(row.project, payload.name);
            }
            return {
              events:
                payload.name === row.name
                  ? []
                  : [{ type: "thread.renamed", payload: { name: payload.name } }],
              result: {
                ...toView({ ...row, name: payload.name }, settings),
                previousName: row.name,
              },
            };
          }),
        ),
        [THREAD_ARCHIVE]: command(ArchivePayload, ({ threadId }, { now }) =>
          Effect.gen(function* () {
            const config = yield* loadConfig;
            const settings = yield* settingsOf(config);
            if (threadId === undefined) return yield* reject("Archive needs a Thread.");
            const row = yield* threadById(threadId);
            if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            if (row.archived_at !== null) {
              return yield* reject(
                `Thread ${row.project}/${row.name} (${row.thread_id}) is already archived.`,
              );
            }
            return {
              events: [{ type: "thread.archived", payload: {} }],
              cancelUnsettledEffects: { reason: "Thread archived." },
              result: { archived: [toView({ ...row, archived_at: now }, settings)] },
            };
          }),
        ),
      },
      projectors: {
        "thread.created": (event) =>
          Effect.gen(function* () {
            const created = yield* Schema.decodeUnknownEffect(CreatedEvent)(event.payload).pipe(
              Effect.orDie,
            );
            yield* sql`
              INSERT INTO threads (
                thread_id, project, name, harness, model, permission_mode, cwd, created_at
              ) VALUES (
                ${created.threadId}, ${created.project}, ${created.name}, ${created.harness},
                ${created.model}, ${created.permissionMode}, ${created.cwd}, ${event.occurredAt}
              )
            `.pipe(
              Effect.catchIf(
                (error) => isConstraintOn(error, "threads.project, threads.name"),
                () => nameTaken(created.project, created.name),
              ),
            );
          }),
        "thread.renamed": (event) =>
          Effect.gen(function* () {
            const renamed = yield* Schema.decodeUnknownEffect(RenamedEvent)(event.payload).pipe(
              Effect.orDie,
            );
            const row = yield* threadById(event.threadId!);
            yield* sql`
              UPDATE threads SET name = ${renamed.name} WHERE thread_id = ${event.threadId!}
            `.pipe(
              Effect.catchIf(
                (error) => isConstraintOn(error, "threads.project, threads.name"),
                () => nameTaken(row!.project, renamed.name),
              ),
            );
          }),
        "thread.archived": (event) =>
          sql`
            UPDATE threads SET archived_at = ${event.occurredAt} WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid),
      },
      queries: {
        [THREAD_RESOLVE]: query(RefInput, (input) =>
          Effect.gen(function* () {
            const config = yield* loadConfig;
            const settings = yield* settingsOf(config);
            return toView(yield* resolve(config, input), settings);
          }),
        ),
        [THREAD_SHOW]: query(RefInput, (input) =>
          Effect.gen(function* () {
            const config = yield* loadConfig;
            const settings = yield* settingsOf(config);
            return toDetail(yield* resolve(config, input), settings);
          }),
        ),
        [THREAD_LIST]: query(ListInput, (input) =>
          Effect.gen(function* () {
            const config = yield* loadConfig;
            const settings = yield* settingsOf(config);
            const project =
              input.all === true ? undefined : yield* currentProjectName(config, input);
            const rows = yield* sql<ThreadRow>`
              SELECT * FROM threads
              WHERE (${project ?? null} IS NULL OR project = ${project ?? null})
                AND (${input.archived === true ? 1 : 0} = 1 OR archived_at IS NULL)
              ORDER BY project, created_at, rowid
            `;
            return {
              project: project ?? null,
              threads: rows.map((row) => toView(row, settings)),
              problems: config.projectProblems.map(Config.formatProblem),
            } satisfies ListResult;
          }),
        ),
      },
    };
  });
