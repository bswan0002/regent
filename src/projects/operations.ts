/** The projects module's operations that clients call (`engine/Operation.ts`), for #487. */
import * as Schema from "effect/Schema";
import { commandOperation } from "../engine/Operation.ts";

/** `regent project rename <old> <new>`. The user only. */
export const PROJECT_RENAME = "project.rename";
/** `regent project rm <name>`. The user only. */
export const PROJECT_REMOVE = "project.remove";

/** A project file for the CLI to move, as the daemon's config directory names it. */
const FileMove = Schema.Struct({ from: Schema.String, to: Schema.String });

/**
 * Moves a project's Threads, archived ones included, to a new name; the CLI then moves `file`.
 * `file` is null when the new name's file already declares the project: one renamed by hand.
 */
export const ProjectRename = commandOperation(PROJECT_RENAME, {
  payload: Schema.Struct({ from: Schema.String, to: Schema.String }),
  result: Schema.Struct({
    from: Schema.String,
    to: Schema.String,
    movedThreads: Schema.Number,
    file: Schema.NullOr(FileMove),
  }),
  humanOnly: true,
});

/** Checks that a project can go; the CLI then sets `file` aside. Records nothing. */
export const ProjectRemove = commandOperation(PROJECT_REMOVE, {
  payload: Schema.Struct({ project: Schema.String }),
  result: Schema.Struct({
    project: Schema.String,
    file: FileMove,
    /** How many archived Threads still record the project's name. */
    archivedThreads: Schema.Number,
  }),
  humanOnly: true,
});
