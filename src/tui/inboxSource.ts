/**
 * The Inbox's reads and its one write in `regent tui` (#547): the user's Messages (`HumanInbox`),
 * an approval's call (`ApprovalGet`), a question's text (`RequestGet`), and `x`'s
 * `HumanInboxRead`, as `regent inbox`, `regent approve`, and `regent requests` send them. Each
 * resolves a Promise for the app, which renders outside any Effect runtime.
 */
import * as Effect from "effect/Effect";
import type { ApprovalView } from "../approvals/approvals.ts";
import type { HumanMessageView } from "../attention/operations.ts";
import type { BatchView, RequestView } from "../requests/operations.ts";
import type { InboxRow } from "./inbox.ts";
import { err, ok, type Status } from "./statusLine.ts";

type Failure = { readonly message: string };

/** The Inbox's view of the Daemon, as the app calls it. */
export interface InboxSource {
  /** The user's unread Messages, or with `all` every one. */
  readonly messages: (all: boolean) => Promise<ReadonlyArray<HumanMessageView>>;
  readonly approval: (approvalId: string) => Promise<ApprovalView>;
  /** The question, or null when the id names a batch. */
  readonly question: (requestId: string) => Promise<RequestView | null>;
  /** Marks the row's Message read, resolving with what the status line says. Never rejects. */
  readonly markRead: (row: InboxRow) => Promise<Status>;
}

export interface InboxFromTuiOptions {
  readonly messages: (
    all: boolean,
  ) => Effect.Effect<{ readonly messages: ReadonlyArray<HumanMessageView> }, Failure>;
  readonly approval: (approvalId: string) => Effect.Effect<ApprovalView, Failure>;
  readonly request: (requestId: string) => Effect.Effect<RequestView | BatchView, Failure>;
  readonly markRead: (
    messageIds: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly read: ReadonlyArray<string> }, Failure>;
}

/** Rejects with the failure: the app shows the item's summary when a query fails. */
const promise = <A>(effect: Effect.Effect<A, Failure>) => Effect.runPromise(effect);

export const inboxFromTui = (options: InboxFromTuiOptions): InboxSource => ({
  messages: (all) => promise(Effect.map(options.messages(all), (inbox) => inbox.messages)),
  approval: (approvalId) => promise(options.approval(approvalId)),
  question: (requestId) =>
    promise(Effect.map(options.request(requestId), (view) => ("task" in view ? view : null))),
  markRead: (row) => {
    if (row.messageId === null) {
      return Promise.resolve(err(`Couldn't find the Message from ${row.name}.`));
    }
    return Effect.runPromise(
      options.markRead([row.messageId]).pipe(
        Effect.map(({ read }) =>
          read.length === 0
            ? ok(`The Message from ${row.name} was already read.`)
            : ok(`Marked the Message from ${row.name} read.`),
        ),
        Effect.catch((failure) =>
          Effect.succeed(
            err(`Couldn't mark the Message from ${row.name} read: ${failure.message}`),
          ),
        ),
      ),
    );
  },
});
