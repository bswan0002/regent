/**
 * The app's Daemon calls, shared by `regent tui` and its test (#625). Those that carry the sender
 * go through the shell's Verbs (#621) by the Thread id the app holds, so none sends a resolve
 * query. The user adds no credentials, so the Daemon gets what the plain client would send; an
 * agent's shell adds its own, so what its TUI does is recorded as its Thread's (ADR-0020).
 */
import * as Effect from "effect/Effect";
import { ApprovalAnswer, ApprovalGet } from "../approvals/operations.ts";
import { ThreadAttach } from "../attach/operations.ts";
import { HumanInbox, HumanInboxRead } from "../attention/operations.ts";
import type { DaemonClient } from "../client/DaemonClient.ts";
import * as Verbs from "../client/Verbs.ts";
import { MessageSend, WakeBudgetReset } from "../headless/operations.ts";
import { PullRequestsRefresh } from "../pullRequests/operations.ts";
import { QuestionAnswer, RequestGet } from "../requests/operations.ts";
import { ThreadSettle, ThreadUnsettle } from "../threads/operations.ts";
import { WaitCancel } from "../waits/operations.ts";
import type { AppProps } from "./App.ts";
import { attachFromTui } from "./attach.ts";
import { inboxFromTui } from "./inboxSource.ts";
import { settleFromTui } from "./settle.ts";
import { err, ok } from "./statusLine.ts";

export interface TuiDaemonOptions {
  /**
   * The connection open now. Read at each call, so after a Daemon restart the calls go on the
   * new one.
   */
  readonly current: () => DaemonClient;
  /** The TUI's own Rex block (`REX_BLOCK`), the origin of its attaches; undefined outside Rex. */
  readonly origin: string | undefined;
  /** Who the calls speak for: the user unless the TUI runs in an agent's shell. */
  readonly speaker?: Verbs.Speaker;
}

export const tuiDaemonCalls = (
  options: TuiDaemonOptions,
): Pick<
  AppProps,
  "attach" | "archive" | "settle" | "unsettle" | "cancelWait" | "refreshPullRequests" | "inbox"
> => {
  const { current } = options;
  const verbs = Verbs.make(options.speaker ?? { kind: "human" }, () => Effect.sync(current));
  const result = <A>({ result }: { readonly result: A }) => result;
  const to = (threadId: string) => ({ to: { threadId } });
  return {
    attach: attachFromTui({
      dispatch: (threadId, payload) =>
        verbs.command(ThreadAttach, payload, to(threadId)).pipe(Effect.map(result)),
      origin: options.origin,
    }),
    // What `regent archive` sends, the TUIs of attached Threads closed first (#782).
    archive: (thread) =>
      Effect.runPromise(
        verbs.archive({ thread: { ref: thread.id } }).pipe(
          Effect.map(({ archived }) => {
            if (archived.outcome === "already-archived") {
              return ok(`${thread.name} was already archived.`);
            }
            const below = archived.archived.length - 1;
            const failed = archived.failedMessages.length;
            return ok(
              `Archived ${thread.name}${below > 0 ? ` and ${below} Thread${below === 1 ? "" : "s"} below it` : ""}.${failed > 0 ? ` ${failed} undelivered Message${failed === 1 ? "" : "s"} failed.` : ""}`,
            );
          }),
          Effect.catch((error) =>
            Effect.succeed(err(`Couldn't archive ${thread.name}: ${error.message}`)),
          ),
        ),
      ),
    ...settleFromTui({
      settle: (threadId, payload) =>
        verbs.command(ThreadSettle, payload, to(threadId)).pipe(Effect.map(result)),
      unsettle: (threadId) =>
        verbs.command(ThreadUnsettle, {}, to(threadId)).pipe(Effect.map(result)),
    }),
    // What `regent cancel <wait-id>` sends: a cancel of any Thread's wait (#718).
    cancelWait: (thread, wait) =>
      Effect.runPromise(
        verbs.command(WaitCancel, { waitId: wait.id }).pipe(
          Effect.map(({ result }) =>
            result.status === "cancelling"
              ? ok(`Cancelling ${thread.name}'s wait: Regent stops its command, then wakes it.`)
              : ok(`${thread.name}'s wait ${wait.id} had already ended.`),
          ),
          Effect.catch((error) =>
            Effect.succeed(err(`Couldn't cancel ${thread.name}'s wait: ${error.message}`)),
          ),
        ),
      ),
    // What `regent pr refresh [<thread>]` sends (#798), or for `R` with the project shown.
    refreshPullRequests: (scope) =>
      Effect.runPromise(
        // It carries no sender: what it does is the same whoever asks.
        (scope.kind === "thread"
          ? current().dispatch(PullRequestsRefresh, {}, { threadId: scope.thread.id })
          : current().dispatch(
              PullRequestsRefresh,
              scope.project === null ? {} : { project: scope.project },
            )
        ).pipe(
          Effect.map(({ workspaces }) => {
            if (scope.kind === "project") {
              const [only] = workspaces;
              return ok(
                only === undefined
                  ? "No isolated workspace to refresh."
                  : workspaces.length === 1
                    ? `Refreshing the pull requests of ${only.name}'s workspace.`
                    : `Refreshing the pull requests of ${workspaces.length} workspaces.`,
              );
            }
            const { thread } = scope;
            const [owner] = workspaces;
            if (owner === undefined) {
              return err(`${thread.name} has no isolated workspace to refresh.`);
            }
            return ok(
              owner.threadId === thread.id
                ? `Refreshing ${thread.name}'s pull requests.`
                : `Refreshing the pull requests of ${owner.name}'s workspace.`,
            );
          }),
          Effect.catch((error) =>
            Effect.succeed(
              err(
                `Couldn't refresh ${scope.kind === "thread" ? `${scope.thread.name}'s ` : ""}pull requests: ${error.message}`,
              ),
            ),
          ),
        ),
      ),
    inbox: inboxFromTui({
      messages: (all) => current().query(HumanInbox, { all }),
      approval: (approvalId) => current().query(ApprovalGet, { approvalId }),
      request: (requestId) => verbs.query(RequestGet, { requestId }).pipe(Effect.map(result)),
      markRead: (messageIds) => current().dispatch(HumanInboxRead, { messageIds }),
      answerApproval: (threadId, payload) =>
        verbs.command(ApprovalAnswer, payload, to(threadId)).pipe(Effect.map(result)),
      // The generic command, not the answer verb, which reads the Request first.
      answerQuestion: (threadId, payload) =>
        verbs.command(QuestionAnswer, payload, to(threadId)).pipe(Effect.map(result)),
      send: (threadId, body) =>
        verbs.command(MessageSend, { body }, to(threadId)).pipe(Effect.map(result)),
      resetBudget: (threadId) =>
        verbs.command(WakeBudgetReset, {}, to(threadId)).pipe(Effect.map(result)),
    }),
  };
};
