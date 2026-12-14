/** The workspaces module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { commandOperation, queryOperation, streamOperation } from "../engine/Operation.ts";
import {
  WORKSPACE_FIND,
  WORKSPACE_REMOVE,
  WORKSPACE_SETTLED,
  WorkspaceStatus,
} from "./workspaces.ts";

/** What `regent workspace rm` reports, and how `workspace.find` names the Thread. */
const LabelledStatus = Schema.Struct({ ...WorkspaceStatus.fields, thread: Schema.String });
export type RemoveResult = typeof LabelledStatus.Type;

/** `regent workspace rm <thread> [--force]`: discards a kept workspace. */
export const WorkspaceRemove = commandOperation(WORKSPACE_REMOVE, {
  payload: Schema.Struct({ force: Schema.optionalKey(Schema.Boolean) }),
  result: LabelledStatus,
  hookForbidden: true,
});

export const WorkspaceFind = queryOperation(WORKSPACE_FIND, {
  input: Schema.Struct({ ref: Schema.String, project: Schema.optionalKey(Schema.String) }),
  result: LabelledStatus,
});

export const WorkspaceSettled = streamOperation(WORKSPACE_SETTLED, {
  input: Schema.Struct({ threadId: Schema.String }),
  event: WorkspaceStatus,
});

/** A directory's path ends in a slash. Both kinds are relative to the workspace. */
const WorkspacePath = Schema.Struct({
  kind: Schema.Literals(["file", "directory"]),
  path: Schema.String,
});
export type WorkspacePath = typeof WorkspacePath.Type;

/** The files and directories in a Thread's workspace that best match what was typed (#902). */
export const WorkspacePaths = queryOperation("workspace.paths", {
  input: Schema.Struct({
    threadId: Schema.String,
    query: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  result: Schema.Array(WorkspacePath),
});
