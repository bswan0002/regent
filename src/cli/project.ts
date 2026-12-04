/**
 * `regent project rm` and `regent project rename` (#487). The daemon decides and moves the
 * Threads; this process moves the project's file, at the path the daemon names, so both work in
 * the daemon's config directory.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Moves a project's file, as a user would by hand.
import * as NodeFS from "node:fs";
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProjectRemove, ProjectRename } from "../projects/operations.ts";
import { counted } from "../threads/vocabulary.ts";
import { requireHuman } from "./CliHost.ts";
import { jsonFlag, printJson } from "./output.ts";
import { withDaemon } from "./threads.ts";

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
      requireHuman("rename a project"),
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
      requireHuman("remove a project"),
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
  Command.withDescription("Manage projects."),
  Command.withSubcommands([rmCommand, renameCommand]),
);
