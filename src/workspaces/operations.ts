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

/** `regent workspace rm <thread> [--force]`: only the user discards a kept workspace. */
export const WorkspaceRemove = commandOperation(WORKSPACE_REMOVE, {
  payload: Schema.Struct({ force: Schema.optionalKey(Schema.Boolean) }),
  result: LabelledStatus,
  humanOnly: true,
});

export const WorkspaceFind = queryOperation(WORKSPACE_FIND, {
  input: Schema.Struct({ ref: Schema.String, project: Schema.optionalKey(Schema.String) }),
  result: LabelledStatus,
});

export const WorkspaceSettled = streamOperation(WORKSPACE_SETTLED, {
  input: Schema.Struct({ threadId: Schema.String }),
  event: WorkspaceStatus,
});
