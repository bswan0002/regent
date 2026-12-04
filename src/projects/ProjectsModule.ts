/**
 * Renaming and removing a project (#487). A Thread records its project by name, so a rename moves
 * its Threads. The daemon decides and moves the Threads; the CLI moves the file the decision
 * names, since a decider reads config but never writes it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Checks which project files exist, as Config reads them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../config/Config.ts";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import {
  command,
  CommandRejected,
  type ModuleFactory,
  projector,
  stage,
} from "../engine/Module.ts";
import { counted, NAME_PATTERN } from "../threads/vocabulary.ts";
import { removable, type WorkspaceRow } from "../workspaces/workspaces.ts";
import { PROJECT_REMOVE, PROJECT_RENAME, ProjectRemove, ProjectRename } from "./operations.ts";

const ProjectRenamed = eventDefinition("project.renamed", {
  payload: Schema.Struct({ from: Schema.String, to: Schema.String }),
});

export interface ProjectsModuleOptions {
  readonly configDir: string;
}

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

interface ThreadRow extends WorkspaceRow {
  readonly name: string;
  readonly archived_at: number | null;
}

/**
 * The Rex session `file` gives a project named `name`: its `rex_session`, else the name, as
 * `Config` resolves it. Read raw, since an explicit `rex_session` equal to the name is a pin.
 */
const rexSessionOf = (file: string, name: string) => {
  const parsed = Config.readToml(file);
  const value: unknown = parsed.ok ? parsed.value : undefined;
  const pinned =
    typeof value === "object" && value !== null && "rex_session" in value
      ? value.rex_session
      : undefined;
  return typeof pinned === "string" && pinned !== "" ? pinned : name;
};

export const makeProjectsModule: (options: ProjectsModuleOptions) => ModuleFactory = Effect.fn(
  "ProjectsModule.makeProjectsModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const fileOf = (name: string) => NodePath.join(options.configDir, "projects", `${name}.toml`);
  const threadsIn = (project: string) =>
    sql<ThreadRow>`
      SELECT name, archived_at, workspace_provider, workspace_state
      FROM threads WHERE project = ${project} ORDER BY created_at, rowid
    `;

  return {
    name: "projects",
    commands: {
      [PROJECT_RENAME]: command(ProjectRename, ({ payload: { from, to } }) =>
        Effect.gen(function* () {
          if (!NAME_PATTERN.test(to)) {
            return yield* reject(
              `"${to}" is not a valid project name. Use up to 64 letters, digits, ".", "_", and "-", starting with a letter or digit.`,
            );
          }
          if (from === to) return yield* reject(`Project ${from} is already named ${to}.`);
          const fromFile = fileOf(from);
          const toFile = fileOf(to);
          const fromDeclared = NodeFS.existsSync(fromFile);
          const toDeclared = NodeFS.existsSync(toFile);
          const moving = yield* threadsIn(from);
          if (!fromDeclared && moving.length === 0) {
            return yield* reject(
              `No project named "${from}": no Thread records it and ${fromFile} does not exist.`,
            );
          }
          if (fromDeclared && toDeclared) {
            return yield* reject(`${toFile} already declares project ${to}.`);
          }
          if (!fromDeclared && !toDeclared) {
            return yield* reject(
              `${fromFile} does not exist, so no file would declare ${to}. Write ${toFile} first, then rename again to move ${from}'s Threads there.`,
            );
          }
          if ((yield* threadsIn(to)).length > 0) {
            return yield* reject(
              `Threads already record project ${to}, so renaming ${from} to it would give them ${from}'s file, or merge two projects' Threads.`,
            );
          }
          // Without its own file, `from` was declared by the file now at `to`, renamed by hand.
          const declaring = fromDeclared ? fromFile : toFile;
          const before = rexSessionOf(declaring, from);
          const after = rexSessionOf(declaring, to);
          const attached = yield* sql<{ readonly name: string }>`
            SELECT t.name FROM attachments a JOIN threads t ON t.thread_id = a.thread_id
            WHERE t.project = ${from} ORDER BY t.name
          `;
          if (attached.length > 0 && before !== after) {
            const one = attached.length === 1;
            return yield* reject(
              `${attached.map((row) => `${from}/${row.name}`).join(", ")} ${one ? "is" : "are"} attached in Rex session ${before}, which would become ${after}. Detach ${one ? "it" : "them"} first, or set rex_session = "${before}" in ${declaring}.`,
            );
          }
          yield* stage([newEvent(ProjectRenamed, { from, to })]);
          return {
            result: {
              from,
              to,
              movedThreads: moving.length,
              file: fromDeclared ? { from: fromFile, to: toFile } : null,
            },
          };
        }),
      ),
      [PROJECT_REMOVE]: command(ProjectRemove, ({ payload: { project } }) =>
        Effect.gen(function* () {
          const file = fileOf(project);
          if (!NodeFS.existsSync(file)) {
            return yield* reject(`No file declares project ${project}: ${file} does not exist.`);
          }
          const rows = yield* threadsIn(project);
          const unarchived = rows.filter((row) => row.archived_at === null).map((row) => row.name);
          if (unarchived.length > 0) {
            const one = unarchived.length === 1;
            return yield* reject(
              `Project ${project} has ${counted(unarchived.length, "Thread")} that ${one ? "isn't" : "aren't"} archived: ${unarchived.join(", ")}. Archive ${one ? "it" : "them"} first, with \`regent archive <thread> --project ${project}\`.`,
            );
          }
          // Only the file holds a `command` provider's `remove`; git-worktree needs no config.
          const needFile = rows
            .filter((row) => row.workspace_provider === "command" && removable(row))
            .map((row) => row.name);
          if (needFile.length > 0) {
            const one = needFile.length === 1;
            return yield* reject(
              `Archived ${needFile.join(", ")} of project ${project} kept ${one ? "an isolated workspace" : "isolated workspaces"} that only ${file}'s remove command can remove. Remove ${one ? "it" : "them"} first, with \`regent workspace rm <thread> --project ${project}\`.`,
            );
          }
          return {
            result: {
              project,
              file: { from: file, to: `${file}.removed` },
              archivedThreads: rows.length,
            },
          };
        }),
      ),
    },
    projectors: [
      projector(ProjectRenamed, ({ payload }) =>
        sql`UPDATE threads SET project = ${payload.to} WHERE project = ${payload.from}`.pipe(
          Effect.asVoid,
        ),
      ),
    ],
  };
});
