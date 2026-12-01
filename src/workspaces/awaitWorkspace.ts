/**
 * The client half of an isolated Delegate (#53): a Delegate result whose Workspace is `creating`
 * waits on the Daemon's `workspace.settled` stream, so the caller gets the Workspace's real path,
 * or the Delegate fails with why the Workspace could not be made (#44, story 107). The CLI and
 * the Adapters' `regent_delegate` share it. A replayed Delegate (the same client request id)
 * waits the same way, so a retry after a lost connection learns the outcome.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { CallError, DaemonClient } from "../client/DaemonClient.ts";
import type { DelegateResult } from "../threads/operations.ts";
import { WorkspaceSettled } from "./operations.ts";

/** The Workspace could not be made, so the Delegate failed and no live Thread was left. */
export class WorkspaceFailed extends Schema.TaggedError<WorkspaceFailed>()("WorkspaceFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** `regent workspace rm` left the Workspace in place, and why. */
export class WorkspaceKept extends Schema.TaggedError<WorkspaceKept>()("WorkspaceKept", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

type Subscribe = DaemonClient["subscribe"];

/** The Thread's Workspace once it is no longer being created or removed. */
export const settledWorkspace = (subscribe: Subscribe, threadId: string) =>
  subscribe(WorkspaceSettled, { threadId }).pipe(
    Stream.runHead,
    Effect.flatMap((first) =>
      Option.isSome(first)
        ? Effect.succeed(first.value)
        : Effect.die(new Error("The Daemon ended workspace.settled without an answer.")),
    ),
  );

/** The Delegate result with its Workspace made, or `WorkspaceFailed`. */
export const finishDelegate = (
  subscribe: Subscribe,
  result: DelegateResult,
): Effect.Effect<DelegateResult, CallError | WorkspaceFailed> =>
  result.workspace.state !== "creating"
    ? Effect.succeed(result)
    : settledWorkspace(subscribe, result.thread.id).pipe(
        Effect.flatMap((status) =>
          status.state === "failed"
            ? Effect.fail(new WorkspaceFailed({ reason: status.reason ?? "It failed." }))
            : status.state !== "ready"
              ? Effect.fail(
                  new WorkspaceFailed({
                    reason: `${result.thread.project}/${result.thread.name} was archived before its Workspace was ready, so it will not do the task.`,
                  }),
                )
              : Effect.succeed({
                  ...result,
                  thread: {
                    ...result.thread,
                    cwd: status.path,
                    workspace: {
                      ...result.thread.workspace,
                      path: status.path,
                      state: status.state,
                    },
                  },
                  workspace: { ...result.workspace, path: status.path, state: status.state },
                } satisfies DelegateResult),
        ),
      );
