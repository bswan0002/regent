/**
 * The client half of an isolated Delegate (#53): a Delegate result whose Workspace is `creating`
 * waits on the Daemon's `workspace.settled` stream, so the caller gets the Workspace's real path,
 * or the Delegate fails with why the Workspace could not be made (#44, story 107). The CLI and
 * the Adapters' `regent_delegate` share it. In a Batch, a failed Workspace fails only its own
 * target (#149). A replayed Delegate (the same client request id) waits the same way, so a retry
 * after a lost connection learns every target's outcome.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { CallError, DaemonClient } from "../client/DaemonClient.ts";
import type {
  BatchDelegateResult,
  DelegatedChild,
  DelegateResult,
  SingleDelegateResult,
} from "../threads/operations.ts";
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

/**
 * A target of a Batch whose isolated Workspace could not be made, and why (#149). Its Request
 * ended as failed, and no live Thread is left for it.
 */
export interface FailedTarget {
  readonly failed: string;
}

/**
 * A Delegate result once the client half has waited for every isolated Workspace: in a Batch,
 * each target is its Child or how it failed.
 */
export type FinishedDelegate =
  | SingleDelegateResult
  | (Omit<BatchDelegateResult, "children"> & {
      readonly children: ReadonlyArray<DelegatedChild | FailedTarget>;
    });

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

/** One Child of a Delegate with its Workspace made, or `WorkspaceFailed`. */
const finishChild = (
  subscribe: Subscribe,
  child: DelegatedChild,
): Effect.Effect<DelegatedChild, CallError | WorkspaceFailed> =>
  child.workspace.state !== "creating"
    ? Effect.succeed(child)
    : settledWorkspace(subscribe, child.thread.id).pipe(
        Effect.flatMap((status) =>
          status.state === "failed"
            ? Effect.fail(new WorkspaceFailed({ reason: status.reason ?? "It failed." }))
            : status.state !== "ready"
              ? Effect.fail(
                  new WorkspaceFailed({
                    reason: `${child.thread.project}/${child.thread.name} was archived before its Workspace was ready, so it will not do the task.`,
                  }),
                )
              : Effect.succeed({
                  ...child,
                  thread: {
                    ...child.thread,
                    cwd: status.path,
                    workspace: {
                      ...child.thread.workspace,
                      path: status.path,
                      state: status.state,
                    },
                  },
                  workspace: { ...child.workspace, path: status.path, state: status.state },
                } satisfies DelegatedChild),
        ),
      );

/**
 * The Delegate result with every Child's Workspace made, or `WorkspaceFailed` for a single
 * target. In a Batch, it waits for every target's Workspace, and a target whose Workspace failed
 * becomes `{failed}`: its Request ended as failed, and the other Children work all the same (#149).
 */
export const finishDelegate = (
  subscribe: Subscribe,
  result: DelegateResult,
): Effect.Effect<FinishedDelegate, CallError | WorkspaceFailed> =>
  !("children" in result)
    ? finishChild(subscribe, result).pipe(Effect.map((child) => ({ ...result, ...child })))
    : Effect.forEach(
        result.children,
        (child): Effect.Effect<DelegatedChild | FailedTarget, CallError> =>
          finishChild(subscribe, child).pipe(
            Effect.catchTags({
              WorkspaceFailed: (error) => Effect.succeed({ failed: error.reason }),
            }),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((children) => ({ ...result, children })));
