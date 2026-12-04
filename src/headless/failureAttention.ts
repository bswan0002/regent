/**
 * Attention for failures that waiting won't fix (#418, #427). A turn that fails `credentials` or
 * `billing` raises one `account-blocked` item per Account and class: later failures on the
 * Account join it, and a completed turn on the Account resolves it. A turn that fails `thread`
 * (an unknown model, an invalid request, a full context window, an output limit) raises one
 * `turn-failed` item on its Thread, resolved by the Thread's next completed turn. Neither pauses
 * nor retries anything; `transient` and `unknown` failures raise nothing.
 *
 * Reads read models and returns events. Never writes.
 *
 * Prior art, t3code at commit 73c1866: a provider instance whose probe fails authentication shows
 * as `unauthenticated`, with a hint saying how to sign in
 * (`packages/provider-acp-registry/src/server/driver.ts`), so the login is fixed once per
 * instance, not per thread. regent's Account plays the instance. Deviation: t3code learns it from
 * a probe; regent from a failed turn, and a completed turn, not a refresh, clears it.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import { type NewEvent, planners } from "../engine/Module.ts";
import type { Accounts } from "./accounts.ts";
import type { FailureClass, TurnFailure } from "./turnFailure.ts";

/** The classes that block an Account until the user fixes it. */
type AccountClass = Extract<FailureClass, "credentials" | "billing">;

const accountKey = (failureClass: AccountClass, account: string) =>
  `account-blocked:${failureClass}:${account}`;

const threadKey = (threadId: string) => `turn-failed:${threadId}`;

const RESOLVES =
  "This resolves when a turn on the Account next completes; send a Thread on it a Message to check.";

const ACCOUNT_TEXT: Record<AccountClass, { readonly what: string; readonly hint: string }> = {
  credentials: {
    what: "a credentials failure",
    hint: `Fix the Account's login or credentials. ${RESOLVES}`,
  },
  billing: {
    what: "a billing or spend failure",
    hint: `Add credits or raise the Account's spend limit. ${RESOLVES}`,
  },
};

const labelled = (failure: TurnFailure) =>
  failure.label === undefined ? "" : ` (${failure.label})`;

export const make = (sql: SqlClient.SqlClient, accounts: Accounts) => {
  /** A turn of the Thread failed: an item for a class only the user can fix. */
  const failed = Effect.fn("failureAttention.failed")(function* (
    commandId: string,
    threadId: string,
    now: number,
    failure: TurnFailure | undefined,
  ) {
    const none: ReadonlyArray<NewEvent> = [];
    if (failure === undefined) return none;
    if (failure.class === "thread") {
      return (yield* openAttention(sql, commandId, now, {
        kind: "turn-failed",
        threadId,
        causeKey: threadKey(threadId),
        summary: `A turn failed${labelled(failure)} in a way only a change to this Thread fixes: an unknown model, an invalid request, a full context window, or an output limit. regent does not retry it.`,
        hint: "See the failure with `regent show <thread>`, then fix its model or Role, or Attach and `/compact` its session, and send it a Message. This resolves when the Thread next completes a turn.",
      })).events;
    }
    if (failure.class !== "credentials" && failure.class !== "billing") return none;
    const account = yield* accounts.accountOf(threadId);
    if (account === undefined) return none;
    const text = ACCOUNT_TEXT[failure.class];
    return (yield* openAttention(sql, commandId, now, {
      kind: "account-blocked",
      threadId,
      causeKey: accountKey(failure.class, account),
      summary: `Account ${account} hit ${text.what}${labelled(failure)}, so its turns fail. regent does not retry them.`,
      hint: text.hint,
    })).events;
  });

  /**
   * A turn of the Thread completed: the Thread's `turn-failed` item resolves, and so do its
   * Account's `account-blocked` items, which the completed turn shows are fixed.
   */
  const completed = Effect.fn("failureAttention.completed")(function* (threadId: string) {
    const none: ReadonlyArray<NewEvent> = [];
    // Most of the time nothing is open: skip the Thread's Account key.
    const any = yield* sql`
      SELECT 1 FROM attention_items
      WHERE resolved_at IS NULL AND kind IN ('account-blocked', 'turn-failed') LIMIT 1
    `;
    if (any.length === 0) return none;
    const account = yield* accounts.accountOf(threadId);
    return yield* resolveAttention(
      sql,
      {
        causeKeys: [
          threadKey(threadId),
          ...(account === undefined
            ? []
            : [accountKey("credentials", account), accountKey("billing", account)]),
        ],
      },
      "A turn completed.",
    );
  });

  return planners({ failed, completed });
};

export type FailureAttention = ReturnType<typeof make>;
