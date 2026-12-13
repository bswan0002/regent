/**
 * The Inbox's reads and writes in `regent tui` (#547, #548), on the operations `regent inbox`,
 * `regent approve`, `regent deny`, `regent answer`, `regent send`, and `regent budget --reset`
 * send. The app renders outside any Effect runtime, so each resolves a Promise; a write resolves
 * with what the status line says, and never rejects.
 */
import * as Effect from "effect/Effect";
import type { ApprovalView } from "../approvals/approvals.ts";
import type { ApprovalAnswerResult } from "../approvals/operations.ts";
import type { HumanMessageView } from "../attention/operations.ts";
import type { BudgetResetResult, SendResult } from "../headless/operations.ts";
import type { AnswerResult, BatchView, RequestView } from "../requests/operations.ts";
import type { InboxRow } from "./inbox.ts";
import { err, ok, type Status } from "./statusLine.ts";

type Failure = { readonly message: string };

/** An approval's answer: allow once or for the session, or deny with an optional reason. */
export type ApprovalChoice =
  | { readonly decision: "allow"; readonly scope: "once" | "session" }
  | { readonly decision: "deny"; readonly reason?: string };

/** The Inbox's view of the Daemon, as the app calls it. */
export interface InboxSource {
  /** The user's unread Messages, or with `all` every one. */
  readonly messages: (all: boolean) => Promise<ReadonlyArray<HumanMessageView>>;
  readonly approval: (approvalId: string) => Promise<ApprovalView>;
  /** The question, or null when the id names a batch. */
  readonly question: (requestId: string) => Promise<RequestView | null>;
  /**
   * Records that the user saw these items (#869), which answers and resolves none. Absent unless
   * the user runs the TUI, so an agent's clears nothing.
   */
  readonly see?: (itemIds: ReadonlyArray<string>) => Promise<void>;
  /** Marks the row's Message read, resolving with what the status line says. Never rejects. */
  readonly markRead: (row: InboxRow) => Promise<Status>;
  /** Answers the row's approval. Never rejects. */
  readonly answerApproval: (row: InboxRow, choice: ApprovalChoice) => Promise<Status>;
  /** Answers the row's question. Never rejects. */
  readonly answerQuestion: (row: InboxRow, answer: string) => Promise<Status>;
  /**
   * Sends the row's Thread a Message from the user: a reply to its Message, which is then marked
   * read, or a Message about any other item. Never rejects.
   */
  readonly send: (row: InboxRow, body: string) => Promise<Status>;
  /** Resets the row's Thread's spent Wake budget. Never rejects. */
  readonly resetBudget: (row: InboxRow) => Promise<Status>;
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
  /** `AttentionSee`, when the user runs the TUI. */
  readonly see?: (itemIds: ReadonlyArray<string>) => Effect.Effect<unknown, Failure>;
  /** `ApprovalAnswer`, addressed to the approval's Thread. */
  readonly answerApproval: (
    threadId: string,
    payload: { readonly approvalId: string } & ApprovalChoice,
  ) => Effect.Effect<ApprovalAnswerResult, Failure>;
  /** `QuestionAnswer`, addressed to the Thread that asked. */
  readonly answerQuestion: (
    threadId: string,
    payload: { readonly questionId: string; readonly answer: string },
  ) => Effect.Effect<AnswerResult, Failure>;
  /** `MessageSend` from the user. */
  readonly send: (threadId: string, body: string) => Effect.Effect<SendResult, Failure>;
  readonly resetBudget: (threadId: string) => Effect.Effect<BudgetResetResult, Failure>;
}

/** Runs a write, turning its failure into the status line's `✗` with `failed` before it. */
const writeStatus = <A>(
  effect: Effect.Effect<A, Failure>,
  done: (result: A) => Status,
  failed: string,
): Promise<Status> =>
  Effect.runPromise(
    effect.pipe(
      Effect.map(done),
      Effect.catch((failure) => Effect.succeed(err(`${failed}: ${failure.message}`))),
    ),
  );

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What became of a Message the user sent, after `Sent your … to <name>`. */
const sentTail = (name: string, sent: SendResult) => {
  switch (sent.outcome) {
    case "woke":
      return `, which wakes for it.`;
    case "queued":
      return `: ${name} reads it when its turn ends.`;
    case "held":
      return `: it is held, as ${name}'s Wake budget is spent.`;
    default:
      return ".";
  }
};

export const inboxFromTui = (options: InboxFromTuiOptions): InboxSource => {
  const { see } = options;
  const markRead = (row: InboxRow): Promise<Status> => {
    if (row.messageId === null) {
      return Promise.resolve(err(`Couldn't find the Message from ${row.name}.`));
    }
    return writeStatus(
      options.markRead([row.messageId]),
      ({ read }) =>
        read.length === 0
          ? ok(`The Message from ${row.name} was already read.`)
          : ok(`Marked the Message from ${row.name} read.`),
      `Couldn't mark the Message from ${row.name} read`,
    );
  };
  /** The row's Thread, which every write but marking read is addressed to. */
  const addressed = (row: InboxRow, write: (threadId: string) => Promise<Status>) =>
    row.threadId === null
      ? Promise.resolve(err(`The item from ${row.name} is about no Thread.`))
      : write(row.threadId);
  return {
    // A query rejects with its failure; the app shows the item's summary in its place.
    messages: (all) =>
      Effect.runPromise(Effect.map(options.messages(all), (inbox) => inbox.messages)),
    approval: (approvalId) => Effect.runPromise(options.approval(approvalId)),
    question: (requestId) =>
      Effect.runPromise(
        Effect.map(options.request(requestId), (view) => ("task" in view ? view : null)),
      ),
    ...(see ? { see: (itemIds) => Effect.runPromise(Effect.asVoid(see(itemIds))) } : {}),
    markRead,
    answerApproval: (row, choice) => {
      const approvalId = row.approvalId;
      if (approvalId === null) return Promise.resolve(err(`${row.name} asked for no approval.`));
      return addressed(row, (threadId) =>
        writeStatus(
          options.answerApproval(threadId, { approvalId, ...choice }),
          ({ call }) =>
            choice.decision === "deny"
              ? ok(`Denied ${row.name}'s call: ${call}.`)
              : ok(
                  `Allowed ${row.name} to run ${call}${choice.scope === "session" ? ", and again this session" : ""}.`,
                ),
          `Couldn't answer ${row.name}'s approval`,
        ),
      );
    },
    answerQuestion: (row, answer) => {
      const questionId = row.questionId;
      if (questionId === null) return Promise.resolve(err(`${row.name} asked no question.`));
      return addressed(row, (threadId) =>
        writeStatus(
          options.answerQuestion(threadId, { questionId, answer }),
          () => ok(`Answered ${row.name}'s question.`),
          `Couldn't answer ${row.name}'s question`,
        ),
      );
    },
    send: (row, body) => {
      const reply = row.what === "message";
      return addressed(row, (threadId) =>
        Effect.runPromise(
          options.send(threadId, body).pipe(
            Effect.matchEffect({
              onFailure: (failure) =>
                Effect.succeed(
                  err(
                    `Couldn't send your ${reply ? "reply" : "Message"} to ${row.name}: ${failure.message}`,
                  ),
                ),
              onSuccess: (sent) => {
                const said = `Sent your ${reply ? "reply" : "Message"} to ${row.name}${sentTail(row.name, sent)}`;
                // A reply marks the Message it answers read; a read one stays as it is.
                if (!reply || row.item === null || row.messageId === null) {
                  return Effect.succeed(ok(said));
                }
                return options.markRead([row.messageId]).pipe(
                  Effect.map(() => ok(said)),
                  Effect.catch((failure) =>
                    Effect.succeed(
                      err(`${said} Couldn't mark its Message read: ${failure.message}`),
                    ),
                  ),
                );
              },
            }),
          ),
        ),
      );
    },
    resetBudget: (row) =>
      addressed(row, (threadId) =>
        writeStatus(
          options.resetBudget(threadId),
          ({ left, released }) =>
            ok(
              `Reset ${row.name}'s Wake budget to ${left}; ${plural(released, "held Message", "held Messages")} released.`,
            ),
          `Couldn't reset ${row.name}'s Wake budget`,
        ),
      ),
  };
};
