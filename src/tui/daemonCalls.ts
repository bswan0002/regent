/**
 * The app's Daemon calls, shared by `regent tui` and its test (#625). Those that carry the sender
 * go through the shell's Verbs (#621) by the Thread id the app holds, so none sends a resolve
 * query. The user adds no credentials, so the Daemon gets what the plain client would send; an
 * agent's shell adds its own, so what its TUI does is recorded as its Thread's (ADR-0020).
 */
import * as Effect from "effect/Effect";
import { ApprovalAnswer, ApprovalGet } from "../approvals/operations.ts";
import { ThreadAttach } from "../attach/operations.ts";
import { AttentionSee, HumanInbox, HumanInboxRead } from "../attention/operations.ts";
import type { DaemonClient } from "../client/DaemonClient.ts";
import * as Verbs from "../client/Verbs.ts";
import { MessageSend, WakeBudgetReset } from "../headless/operations.ts";
import { PullRequestsRefresh } from "../pullRequests/operations.ts";
import { QuestionAnswer, RequestGet } from "../requests/operations.ts";
import { ThreadSet } from "../threads/operations.ts";
import { WaitCancel } from "../waits/operations.ts";
import type { AppProps } from "./App.ts";
import { attachFromTui } from "./attach.ts";
import { inboxFromTui } from "./inboxSource.ts";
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

/** A Thread of the same project by its own name: `alpha:lead` is `lead`. */
const nameIn = (qualified: string) => qualified.slice(qualified.indexOf(":") + 1);

export const tuiDaemonCalls = (
  options: TuiDaemonOptions,
): Pick<
  AppProps,
  "attach" | "archive" | "move" | "cancelWait" | "refreshPullRequests" | "inbox"
> => {
  const { current } = options;
  const speaker = options.speaker ?? { kind: "human" };
  const verbs = Verbs.make(speaker, () => Effect.sync(current));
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
    // What `regent set` sends with a parent or a place.
    move: (thread, request) =>
      Effect.runPromise(
        verbs.command(ThreadSet, request, to(thread.id)).pipe(
          Effect.map(({ result: { moved, placed } }) => {
            const where = placed === undefined ? "" : ` ${placed.side} ${nameIn(placed.thread)}`;
            if (moved === undefined) {
              return ok(
                where === ""
                  ? `${thread.name} was already there.`
                  : `Placed ${thread.name}${where}.`,
              );
            }
            return ok(
              `Moved ${thread.name} ${moved.to === null ? "to the project root" : `inside ${nameIn(moved.to.thread)}`}${where === "" ? "" : `,${where}`}.`,
            );
          }),
          Effect.catch((error) =>
            Effect.succeed(err(`Couldn't move ${thread.name}: ${error.message}`)),
          ),
        ),
      ),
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
    // What `regent pr refresh [<thread>]` sends (#798), or for `R` with the project shown (#803).
    refreshPullRequests: (scope) => {
      const thread = scope.kind === "thread" ? scope.thread : undefined;
      const workspacesOf = (names: ReadonlyArray<string>) =>
        names.length === 1
          ? `Refreshing the pull requests of ${names[0]}'s workspace.`
          : `Refreshing the pull requests of ${names.length} workspaces.`;
      return Effect.runPromise(
        // It carries no sender: what it does is the same whoever asks.
        current()
          .dispatch(
            PullRequestsRefresh,
            scope.kind === "project" && scope.project !== null ? { project: scope.project } : {},
            thread === undefined ? {} : { threadId: thread.id },
          )
          .pipe(
            Effect.map(({ workspaces, links = [] }) => {
              const names = workspaces.map((workspace) => workspace.name);
              if (thread === undefined) {
                return ok(
                  names.length === 0 && links.length === 0
                    ? "No isolated workspace or linked pull request to refresh."
                    : names.length === 0
                      ? `Refreshing ${links.length === 1 ? "1 linked pull request" : `${links.length} linked pull requests`}.`
                      : workspacesOf(names),
                );
              }
              // A linked Thread's badge is its link's (#948).
              if (links.length > 0) return ok(`Refreshing ${thread.name}'s linked pull request.`);
              if (names.length === 0) {
                return err(
                  `${thread.name} has no isolated workspace or linked pull request to refresh.`,
                );
              }
              return ok(
                workspaces[0]!.threadId === thread.id
                  ? `Refreshing ${thread.name}'s pull requests.`
                  : workspacesOf(names),
              );
            }),
            Effect.catch((error) =>
              Effect.succeed(
                err(
                  `Couldn't refresh ${thread === undefined ? "" : `${thread.name}'s `}pull requests: ${error.message}`,
                ),
              ),
            ),
          ),
      );
    },
    inbox: inboxFromTui({
      messages: (all) => current().query(HumanInbox, { all }),
      approval: (approvalId) => current().query(ApprovalGet, { approvalId }),
      request: (requestId) => verbs.query(RequestGet, { requestId }).pipe(Effect.map(result)),
      ...(Verbs.isHuman(speaker)
        ? {
            see: (itemIds: ReadonlyArray<string>) => current().dispatch(AttentionSee, { itemIds }),
          }
        : {}),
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
