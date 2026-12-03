/**
 * Paused Accounts (#418, #421; GLOSSARY "Account", "Paused account"). A turn that fails at its
 * Account's usage limit, with a reset time its Harness reported, pauses the Account until then.
 * While it is paused, the Inbox of each Thread on it waits (`inbox.ts` `holdOf`), Headless and
 * Attached alike; turns already running carry on. A timer due at the reset, an outbox effect
 * that belongs to no Thread, lifts the pause, and Ben hears of it through one Attention item per
 * Account. Each Thread then delivers again, under its own lock, and a Headless one whose latest
 * turn failed at the limit is continued first (`continuations.ts` `afterUsageLimit`).
 *
 * The hold is derived, as a missing directory's is: a Thread on a paused Account waits, however
 * it came to be on it, and lifting the pause releases them all at once. A recorded hold (Ben's
 * stop, the crash-loop cap) still needs Ben.
 *
 * Reads read models and returns events and effects. Never writes.
 *
 * Prior art, t3code at commit 73c1866: `O2/UsageLimitRecoveryWorker.ts` resumes a thread whose
 * latest run failed at the usage limit once its reset passes, with "Continue where you left off."
 * and only while `autoResumeLimitedThreads` is on. Deviations:
 * - t3code waits per thread; regent pauses the Account, so the Threads sharing it wait too.
 * - t3code finds due threads with a sweep; regent arms one outbox timer per pause.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import * as Config from "../config/Config.ts";
import { newEvent } from "../engine/Event.ts";
import { type NewEffect, type NewEvent, planners } from "../engine/Module.ts";
import { scrubbedEnv } from "../env.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { roleLaunchSettings } from "../harness/roleLaunch.ts";
import { AccountLifted, AccountPaused } from "./decisions.ts";
import type { AccountPause } from "./operations.ts";
import type { TurnFailure } from "./turnFailure.ts";

/** The timer that lifts a pause at its reset. */
export const ACCOUNT_LIFT_EFFECT = "account.lift";
/** Runs a lifted Account's resume for one of its Threads, under that Thread's lock. */
export const ACCOUNT_RESUME_EFFECT = "account.resume";

export interface PausedAccountRow {
  readonly account: string;
  readonly harness: string;
  readonly paused_at: number;
  readonly paused_until: number;
  readonly reported: number;
  readonly fallback_streak: number;
  readonly paused_by: string;
  readonly lifted_at: number | null;
}

interface LaunchRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: string;
  readonly model: string | null;
  readonly launch: string | null;
}

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

/**
 * The cause key of a pause's Attention item. A pause extended to a later reset replaces its
 * item, so the Account still has one, and it names the reset that holds.
 */
const causeKey = (account: string, until: number) => `usage-limit:${account}:${until}`;

/** Whether a lifted pause continues the Threads its limit cut off (`resume_after_usage_limit`). */
export const resumesAfterUsageLimit = (configDir: string): boolean => {
  const settings = Config.load(configDir).settings;
  return "problem" in settings
    ? Config.DEFAULT_SETTINGS.resumeAfterUsageLimit
    : settings.resumeAfterUsageLimit;
};

export const make = (sql: SqlClient.SqlClient, configDir: string, harnesses: HarnessRegistry) => {
  /** The Account a Thread's launches bill to, from its Role's `[launch]` over the Daemon's env. */
  const keyOf = (row: LaunchRow): string | undefined => {
    const role = roleLaunchSettings(row.launch);
    return harnesses.get(row.harness)?.account({
      env: scrubbedEnv(process.env, role.env),
      launchArgs: role.args,
      model: row.model,
    });
  };

  const liveThreads = sql<LaunchRow>`
    SELECT thread_id, project, name, harness, model, launch FROM threads
    WHERE archived_at IS NULL ORDER BY created_at, rowid
  `;

  const launchOf = (threadId: string) =>
    sql<LaunchRow>`
      SELECT thread_id, project, name, harness, model, launch FROM threads
      WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]));

  const accountOf = Effect.fn("accounts.accountOf")(function* (threadId: string) {
    const row = yield* launchOf(threadId);
    return row === undefined ? undefined : keyOf(row);
  });

  const pauseRow = (account: string) =>
    sql<PausedAccountRow>`
      SELECT * FROM paused_accounts WHERE account = ${account} AND lifted_at IS NULL
    `.pipe(Effect.map((rows) => rows[0]));

  /** The pause on the Thread's Account, while one holds. */
  const pauseOf = Effect.fn("accounts.pauseOf")(function* (threadId: string) {
    // Most of the time nothing is paused: skip the Thread's key.
    const any = yield* sql`SELECT 1 FROM paused_accounts WHERE lifted_at IS NULL LIMIT 1`;
    if (any.length === 0) return undefined;
    const account = yield* accountOf(threadId);
    return account === undefined ? undefined : yield* pauseRow(account);
  });

  /** The pause as shown, while one holds. */
  const pauseView = Effect.fn("accounts.pauseView")(function* (threadId: string) {
    const row = yield* pauseOf(threadId);
    return row === undefined
      ? undefined
      : ({ account: row.account, until: iso(row.paused_until) } satisfies AccountPause);
  });

  /** The live Threads on an Account, oldest first: the order their Inboxes resume in. */
  const threadsOn = Effect.fn("accounts.threadsOn")(function* (account: string) {
    return (yield* liveThreads).filter((row) => keyOf(row) === account);
  });

  /**
   * A turn of the Thread failed. At the usage limit, with a reset still ahead, its Account
   * pauses until the reset, or a running pause is extended to it; a pause is never shortened.
   * The timer is the outbox's, so it survives a Daemon restart, and belongs to no Thread, so
   * archiving or stopping this one leaves it be.
   */
  const failed = Effect.fn("accounts.failed")(function* (
    commandId: string,
    threadId: string,
    now: number,
    failure: TurnFailure | undefined,
  ) {
    const none = { events: [] as Array<NewEvent>, effects: [] as Array<NewEffect> };
    if (failure?.class !== "usage-limit") return none;
    // A limit with no reset time, or one already past, is #425's fallback.
    const until = failure.resetsAt;
    if (until === undefined || until <= now) return none;
    const row = yield* launchOf(threadId);
    const account = row === undefined ? undefined : keyOf(row);
    if (row === undefined || account === undefined) return none;
    const running = yield* pauseRow(account);
    if (running !== undefined && running.paused_until >= until) return none;
    const replaced =
      running === undefined
        ? []
        : yield* resolveAttention(
            sql,
            { causeKeys: [causeKey(account, running.paused_until)] },
            `Another of the Account's turns hit the limit, which resets later, at ${iso(until)}.`,
          );
    const waiting = (yield* threadsOn(account)).map((thread) => `${thread.project}/${thread.name}`);
    const raised = yield* openAttention(sql, commandId, now, {
      kind: "usage-limit",
      threadId,
      causeKey: causeKey(account, until),
      summary: `Account ${account} hit its usage limit, so its Threads wait until it resets at ${iso(until)}: ${waiting.join(", ")}. ${
        resumesAfterUsageLimit(configDir)
          ? "regent then continues the Threads the limit cut off, and delivers what waited."
          : "regent then delivers what waited, but continues nothing: `resume_after_usage_limit` is off."
      }`,
      hint: "Nothing to do: regent lifts the pause at the reset, and this resolves then. `regent show <thread>` says until when a Thread waits.",
    });
    return {
      events: [
        newEvent(AccountPaused, {
          account,
          harness: row.harness,
          pausedUntil: until,
          reported: true,
        }),
        ...replaced,
        ...raised.events,
      ],
      effects: [
        {
          id: `effect:account-lift:${account}:${until}`,
          type: ACCOUNT_LIFT_EFFECT,
          payload: { account, pausedUntil: until },
          delayMs: until - now,
          threadId: null,
        },
      ],
    };
  });

  /**
   * The timer of a pause that ended at `pausedUntil` fired: the pause lifts, its Attention item
   * resolves, and each Thread on the Account resumes under its own lock. A timer a later
   * failure superseded, by extending the pause, does nothing.
   */
  const lift = Effect.fn("accounts.lift")(function* (
    commandId: string,
    account: string,
    pausedUntil: number,
  ) {
    const running = yield* pauseRow(account);
    if (running?.paused_until !== pausedUntil) {
      return { events: [] as Array<NewEvent>, effects: [] as Array<NewEffect> };
    }
    const resolved = yield* resolveAttention(
      sql,
      { causeKeys: [causeKey(account, pausedUntil)] },
      "The Account's usage limit reset, so regent lifted the pause.",
    );
    const threads = yield* threadsOn(account);
    return {
      events: [newEvent(AccountLifted, { account }), ...resolved],
      effects: threads.map((thread): NewEffect => ({
        id: `effect:account-resume:${commandId}:${thread.thread_id}`,
        type: ACCOUNT_RESUME_EFFECT,
        payload: {},
        threadId: thread.thread_id,
      })),
    };
  });

  return planners({ accountOf, pauseOf, pauseView, failed, lift });
};

export type Accounts = ReturnType<typeof make>;
