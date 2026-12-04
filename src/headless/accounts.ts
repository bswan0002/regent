/**
 * Paused accounts (#418, #421, #425; GLOSSARY "account", "Paused account"). A turn that fails at
 * its account's usage limit pauses the account until the reset its harness reported. With no reset
 * time, the pause lasts a fallback period that doubles with each fallback pause in a row on the
 * account. While it is paused, the inbox of each Thread on it waits (`inbox.ts` `holdOf`),
 * headless and attached alike, but for the user's own Messages; turns already running carry on. The user
 * hears of it through one attention item per account.
 *
 * A timer, an outbox effect that belongs to no Thread, lifts the pause at its end; a reset too
 * far away gets none. A turn that completes on the account is evidence the limit is gone: it
 * lifts the pause too, and the fallback starts over. Either way, each Thread then delivers
 * again, under its own lock, and a headless one whose latest turn failed at the limit is
 * continued first (`continuations.ts` `afterUsageLimit`).
 *
 * The hold is derived, as a missing directory's is: a Thread on a paused account waits, however
 * it came to be on it, and lifting the pause releases them all at once. A recorded hold (the user's
 * stop, the crash-loop cap) still needs the user.
 *
 * Reads read models and returns events and effects. Never writes.
 *
 * Prior art, t3code at commit 73c1866: `O2/UsageLimitRecoveryWorker.ts` resumes a thread whose
 * latest run failed at the usage limit once its reset passes, with "Continue where you left off."
 * and only while `autoResumeLimitedThreads` is on. Deviations:
 * - t3code waits per thread; regent pauses the account, so the Threads sharing it wait too.
 * - t3code finds due threads with a sweep; regent arms one outbox timer per pause.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import * as Config from "../config/Config.ts";
import { newEvent } from "../engine/Event.ts";
import { type NewEffect, type NewEvent, planners } from "../engine/Module.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { threadLaunchSettings } from "../roles/Roles.ts";
import { threadEnv } from "./launchEnv.ts";
import { AccountTurnCompleted, AccountLifted, AccountPaused } from "./decisions.ts";
import type { AccountPause } from "./operations.ts";
import { isKnownReset, type TurnFailure } from "./turnFailure.ts";

/** The timer that lifts a pause at its reset. */
export const ACCOUNT_LIFT_EFFECT = "account.lift";
/** Runs a lifted account's resume for one of its Threads, under that Thread's lock. */
export const ACCOUNT_RESUME_EFFECT = "account.resume";

export interface PausedAccountRow {
  readonly account: string;
  readonly harness: string;
  /** When the pause took its current end: it began, or a later reset extended it. */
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
  readonly role: string | null;
}

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const HOUR_MS = 60 * 60_000;
/** The longest a fallback pause grows, however many come in a row. */
const FALLBACK_CAP_MS = 5 * HOUR_MS;

/**
 * The fallback pause after `streak` fallback pauses in a row: `usage_limit_fallback_seconds`,
 * doubled for each, up to 5 hours.
 */
const fallbackMs = (configDir: string, streak: number) => {
  const settings = Config.load(configDir).settings;
  const base =
    1000 *
    ("problem" in settings
      ? Config.DEFAULT_SETTINGS.usageLimitFallbackSeconds
      : settings.usageLimitFallbackSeconds);
  return Math.max(base, Math.min(base * 2 ** streak, FALLBACK_CAP_MS));
};

const nothing = () => ({ events: [] as Array<NewEvent>, effects: [] as Array<NewEffect> });

/** Why a pause lasts until it does, as `AccountPause.basis` names it. */
const basisOf = (pause: {
  readonly reported: boolean;
  readonly pausedAt: number;
  readonly until: number;
}) =>
  !pause.reported ? "fallback" : isKnownReset(pause.until, pause.pausedAt) ? undefined : "far";

/**
 * The cause key of a pause's attention item. A pause extended to a later reset replaces its
 * item, so the account still has one, and it names the reset that holds.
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
  /** The account a Thread's launches bill to, from its launch environment (#497). */
  const keyOf = (row: LaunchRow): string | undefined => {
    const role = threadLaunchSettings({ configDir, harnesses }, row);
    return harnesses.get(row.harness)?.account({
      env: threadEnv(role.env),
      launchArgs: role.args,
      model: row.model,
    });
  };

  const liveThreads = sql<LaunchRow>`
    SELECT thread_id, project, name, harness, model, launch, role FROM threads
    WHERE archived_at IS NULL ORDER BY created_at, rowid
  `;

  const launchOf = (threadId: string) =>
    sql<LaunchRow>`
      SELECT thread_id, project, name, harness, model, launch, role FROM threads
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

  /** The pause on the Thread's account, while one holds. */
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
    if (row === undefined) return undefined;
    const basis = basisOf({
      reported: row.reported === 1,
      pausedAt: row.paused_at,
      until: row.paused_until,
    });
    return {
      account: row.account,
      until: iso(row.paused_until),
      ...(basis === undefined ? {} : { basis }),
    } satisfies AccountPause;
  });

  /** The live Threads on an account, oldest first: the order their inboxes resume in. */
  const threadsOn = Effect.fn("accounts.threadsOn")(function* (account: string) {
    return (yield* liveThreads).filter((row) => keyOf(row) === account);
  });

  /** The account's latest pause, running or lifted, which keeps its fallback streak. */
  const latestPause = (account: string) =>
    sql<PausedAccountRow>`SELECT * FROM paused_accounts WHERE account = ${account}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  /** What the account's attention item says, by why the pause lasts until it does. */
  const pauseText = (
    account: string,
    until: number,
    now: number,
    basis: ReturnType<typeof basisOf>,
    waiting: string,
  ) => {
    const after = resumesAfterUsageLimit(configDir)
      ? "Regent then continues the Threads the limit cut off, and delivers what waited."
      : "Regent then delivers what waited, but continues nothing: `resume_after_usage_limit` is off.";
    const early = "A turn that completes on the account lifts the pause sooner.";
    switch (basis) {
      case "fallback":
        return {
          summary: `Account ${account} hit its usage limit, and its harness gave no reset time, so its Threads wait about ${Math.round((until - now) / 60_000)} minutes, until about ${iso(until)}: ${waiting}. ${after}`,
          hint: `Nothing to do: Regent lifts the pause then, and this resolves. ${early} \`regent show <thread>\` says until when a Thread waits.`,
        };
      case "far":
        return {
          summary: `Account ${account} hit its usage limit, which resets at ${iso(until)}, too far away to trust, so its Threads wait with no automatic resume: ${waiting}.`,
          hint: `Send one of its Threads a Message when you think the limit has lifted: your Message is delivered during the pause. ${early}`,
        };
      default:
        return {
          summary: `Account ${account} hit its usage limit, so its Threads wait until it resets at ${iso(until)}: ${waiting}. ${after}`,
          hint: `Nothing to do: Regent lifts the pause at the reset, and this resolves then. ${early} \`regent show <thread>\` says until when a Thread waits.`,
        };
    }
  };

  /**
   * A turn of the Thread failed. At the usage limit, its account pauses until the reset the
   * harness reported, or a running pause is extended to it; a pause is never shortened. With no
   * reset ahead, a pause already running holds, and otherwise the account pauses for the
   * fallback period. The timer, the outbox's, survives a daemon restart and belongs to no Thread.
   */
  const failed = Effect.fn("accounts.failed")(function* (
    commandId: string,
    threadId: string,
    now: number,
    failure: TurnFailure | undefined,
  ) {
    const none = nothing();
    if (failure?.class !== "usage-limit") return none;
    const row = yield* launchOf(threadId);
    const account = row === undefined ? undefined : keyOf(row);
    if (row === undefined || account === undefined) return none;
    const running = yield* pauseRow(account);
    const reported = failure.resetsAt !== undefined && failure.resetsAt > now;
    let until: number;
    let fallbackStreak: number | undefined;
    if (failure.resetsAt !== undefined && reported) {
      until = failure.resetsAt;
      if (running !== undefined && running.paused_until >= until) return none;
    } else {
      if (running !== undefined) return none;
      const streak = (yield* latestPause(account))?.fallback_streak ?? 0;
      until = now + fallbackMs(configDir, streak);
      fallbackStreak = streak + 1;
    }
    const basis = basisOf({ reported, pausedAt: now, until });
    const replaced =
      running === undefined
        ? []
        : yield* resolveAttention(
            sql,
            { causeKeys: [causeKey(account, running.paused_until)] },
            `Another of the account's turns hit the limit, which resets later, at ${iso(until)}.`,
          );
    const waiting = (yield* threadsOn(account)).map((thread) => `${thread.project}/${thread.name}`);
    const raised = yield* openAttention(sql, commandId, now, {
      kind: "usage-limit",
      threadId,
      causeKey: causeKey(account, until),
      ...pauseText(account, until, now, basis, waiting.join(", ")),
    });
    return {
      events: [
        newEvent(AccountPaused, {
          account,
          harness: row.harness,
          pausedUntil: until,
          reported,
          ...(fallbackStreak === undefined ? {} : { fallbackStreak }),
        }),
        ...replaced,
        ...raised.events,
      ],
      effects:
        basis === "far"
          ? []
          : [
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

  /** A running pause ends: its attention item resolves, and each Thread on it resumes. */
  const release = Effect.fn("accounts.release")(function* (
    commandId: string,
    pause: PausedAccountRow,
    why: string,
  ) {
    const resolved = yield* resolveAttention(
      sql,
      { causeKeys: [causeKey(pause.account, pause.paused_until)] },
      why,
    );
    const threads = yield* threadsOn(pause.account);
    return {
      events: resolved,
      effects: threads.map((thread): NewEffect => ({
        id: `effect:account-resume:${commandId}:${thread.thread_id}`,
        type: ACCOUNT_RESUME_EFFECT,
        payload: {},
        threadId: thread.thread_id,
      })),
    };
  });

  /**
   * The timer of a pause that ended at `pausedUntil` fired: the pause lifts, its attention item
   * resolves, and each Thread on the account resumes under its own lock. A timer a later
   * failure superseded, by extending the pause, does nothing.
   */
  const lift = Effect.fn("accounts.lift")(function* (
    commandId: string,
    account: string,
    pausedUntil: number,
  ) {
    const running = yield* pauseRow(account);
    if (running?.paused_until !== pausedUntil) return nothing();
    const released = yield* release(
      commandId,
      running,
      "The account's usage limit reset, so Regent lifted the pause.",
    );
    return {
      events: [newEvent(AccountLifted, { account }), ...released.events],
      effects: released.effects,
    };
  });

  /**
   * A turn of the Thread completed, so its account is past any limit: a running pause lifts, as
   * its timer would, and the next fallback pause starts from the setting again.
   */
  const completed = Effect.fn("accounts.completed")(function* (
    commandId: string,
    threadId: string,
  ) {
    const none = nothing();
    // Most of the time no account has anything to clear: skip the Thread's key.
    const any = yield* sql`
      SELECT 1 FROM paused_accounts WHERE lifted_at IS NULL OR fallback_streak > 0 LIMIT 1
    `;
    if (any.length === 0) return none;
    const account = yield* accountOf(threadId);
    if (account === undefined) return none;
    const row = yield* latestPause(account);
    if (row === undefined || (row.lifted_at !== null && row.fallback_streak === 0)) return none;
    const turnCompleted = newEvent(AccountTurnCompleted, { account });
    if (row.lifted_at !== null) return { events: [turnCompleted], effects: [] as Array<NewEffect> };
    const released = yield* release(
      commandId,
      row,
      "A turn on the account completed, so Regent lifted the pause.",
    );
    return { events: [turnCompleted, ...released.events], effects: released.effects };
  });

  return planners({ accountOf, pauseOf, pauseView, failed, lift, completed });
};

export type Accounts = ReturnType<typeof make>;
