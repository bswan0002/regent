/**
 * An attached TUI whose reports regent missed (#560): its queue would stay held until a detach or
 * the user's next prompt. Two windows, both around a daemon restart:
 * - A turn ended while no daemon ran: its Stop hook found no socket, so the turn stays open and
 *   every Message waits behind it. The transcript shows the end (`TranscriptReaders.endedTurn`),
 *   which ends the turn as its Stop would have.
 * - A delivery recorded sent whose push a crash cut, or one a turn read that no report named: it
 *   stays sent, and every later Message waits behind it. With no turn open, it is settled from the
 *   transcript, as a detach settles what its TUI was handed (#414, ADR-0017), but the TUI stays.
 *
 * Recovery checks each attached Thread whose TUI ran on across the restart; `regent doctor`
 * finds a stuck delivery any other way left behind (`deliveries.stuck`), and `--fix` checks its
 * Thread the same way (`deliveries.settle-stuck`). The check reads the transcript in an effect, so
 * deciders stay pure, and reports what it read as `headless.attached-checked`.
 *
 * t3code has no counterpart: it has no attached TUI, and its provider sessions report every turn's
 * end on the SDK stream (prior-art comment on #1, section 11).
 */
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  again,
  command,
  CommandRejected,
  type CommandHandler,
  effect,
  type EffectHandler,
  type NewEffect,
  query,
  type QueryHandler,
} from "../engine/Module.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import type { TranscriptSpec } from "../harness/HarnessDefinition.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Phase from "../attach/phase.ts";
import * as Decisions from "./decisions.ts";
import { settleEffect, type ThreadRow } from "./decisions.ts";
import {
  DELIVERIES_SETTLE_STUCK,
  DELIVERIES_STUCK,
  DeliveriesSettleStuck,
  DeliveriesStuck,
  STUCK_AFTER_MS,
  type StuckThread,
} from "./operations.ts";
import type { DeliveryRow } from "./readModel.ts";
import type { TurnLedger, TurnSource } from "./TurnLedger.ts";

/** Reads an attached Thread's transcript, and reports what it shows (`headless.attached-checked`). */
export const ATTACHED_CHECK_EFFECT = "headless.attached-check";
const ATTACHED_CHECKED = "headless.attached-checked";

const CheckPayload = Schema.Struct({
  /** The TUI's lease generation: a check of an attach since ended does nothing. */
  generation: Schema.String,
  /** Only deliveries sent at or before this, in epoch milliseconds, are settled. */
  sentBefore: Schema.Number,
  /**
   * How many more times to read an open turn's end the transcript does not show yet. Claude Code
   * writes the turn-end rows once its Stop hooks have run, up to seconds after a Stop that found
   * no daemon, so a check soon after a restart can read too early.
   */
  rechecks: Schema.optionalKey(Schema.Number),
});

/** How often a restart's check reads again, and how many times (`rechecks`). */
const RECHECK_AFTER = Duration.seconds(5);
const RESTART_RECHECKS = 6;

const AttachedChecked = commandOperation(ATTACHED_CHECKED, {
  payload: Schema.Struct({
    ...CheckPayload.fields,
    /** The open turn, which the transcript shows ended. */
    ended: Schema.optionalKey(
      Schema.Struct({
        turnId: Schema.String,
        promptId: Schema.String,
        finalText: Schema.optionalKey(Schema.String),
        read: Schema.Array(Schema.String),
        typedByHuman: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
  result: NoResult,
});

/**
 * A turn's end read from an attached TUI's transcript: its Stop hook's, as `../claude/turns.ts`
 * records an attached Claude's. It lists what the turn read, and its prompt row says who typed it.
 */
const TRANSCRIPT_TURN_END: TurnSource = {
  idleHoldsNothing: false,
  settlesApprovals: false,
  confirmsHumanAtEnd: true,
  endCheckedLater: false,
};

export interface AttachedRecoveryOptions {
  readonly sql: SqlClient.SqlClient;
  readonly decisions: Decisions.Decisions;
  readonly ledger: TurnLedger;
  readonly harnesses: HarnessRegistry;
  /** Where the Thread's harness keeps its transcript, with the env its launches get. */
  readonly transcriptSpec: (thread: ThreadRow) => Effect.Effect<TranscriptSpec | undefined>;
}

export const makeAttachedRecovery = (options: AttachedRecoveryOptions) => {
  const { sql, decisions, ledger, harnesses } = options;
  const { readModel, threadById } = decisions;
  const phases = Phase.make(sql);

  /** The check of the Thread's TUI, as an effect of `commandId`. */
  const checkEffect = (
    commandId: string,
    threadId: string,
    payload: typeof CheckPayload.Type,
  ): NewEffect => ({
    id: `effect:attached-check:${commandId}`,
    type: ATTACHED_CHECK_EFFECT,
    threadId,
    payload,
  });

  /**
   * Whether the Thread's TUI holds at most one delivery, and only while idle, so a delivery still
   * sent with no turn open is one no turn took: a TUI regent can't steer, which waits for each
   * turn's end (#553). One regent steers (pi) may hold a steer for the running turn.
   */
  const holdsOneWhileIdle = (harness: string) =>
    harnesses.get(harness)?.steersWhileAttached !== true;

  /**
   * Deliveries the TUI of lease `generation` was handed by `sentBefore` that are still sent. One
   * sent before regent recorded generations may have been handed to it too (`handedTo`).
   */
  const handedSent = (threadId: string, generation: string, sentBefore: number) =>
    readModel
      .unfinishedDeliveries(threadId)
      .pipe(
        Effect.map((deliveries) =>
          deliveries.filter(
            (delivery: DeliveryRow) =>
              delivery.status === "sent" &&
              Decisions.handedTo(generation, delivery) &&
              (delivery.sent_at ?? 0) <= sentBefore,
          ),
        ),
      );

  /**
   * The check recovery runs for an attached Thread whose TUI ran on across the restart, if it has
   * a turn open or a delivery sent; `now` bounds what it settles to what the last daemon sent.
   */
  const afterRestart = Effect.fn("attachedRecovery.afterRestart")(function* (
    commandId: string,
    row: Decisions.AttachmentRow,
    now: number,
  ) {
    const s = yield* phases.snapshotById(row.thread_id, row.attach_id);
    const thread = yield* threadById(row.thread_id);
    if (
      s === undefined ||
      !Phase.attachedTuiRuns(s) ||
      thread === undefined ||
      !holdsOneWhileIdle(thread.harness)
    ) {
      return [];
    }
    const open = yield* readModel.openTurn(row.thread_id);
    const sent = yield* handedSent(row.thread_id, row.attach_id, now);
    return open === undefined && sent.length === 0
      ? []
      : [
          checkEffect(commandId, row.thread_id, {
            generation: row.attach_id,
            sentBefore: now,
            rechecks: RESTART_RECHECKS,
          }),
        ];
  });

  /** Attached Threads whose deliveries are stuck now (`DeliveriesStuck`). */
  const stuck = Effect.fn("attachedRecovery.stuck")(function* (now: number) {
    const before = now - STUCK_AFTER_MS;
    // The TUI each attach that took its session runs, by Thread.
    const running = new Map(
      (yield* phases.snapshots)
        .filter(Phase.attachedTuiRuns)
        .map((s) => [s.attach.thread_id, s.attach.attach_id]),
    );
    if (running.size === 0) return [];
    const sent = yield* sql<{
      readonly thread_id: string;
      readonly project: string;
      readonly name: string;
      readonly harness: string;
      readonly delivery_id: string;
      readonly sent_at: number;
      readonly messages: number;
      readonly sent_generation: string | null;
    }>`
      SELECT d.thread_id, t.project, t.name, t.harness, d.delivery_id, d.sent_at,
        d.sent_generation,
        (SELECT COUNT(*) FROM messages m WHERE m.delivery_id = d.delivery_id) AS messages
      FROM deliveries d
      JOIN threads t ON t.thread_id = d.thread_id AND t.archived_at IS NULL
      WHERE ${sql.in("d.thread_id", [...running.keys()])}
        AND d.status = 'sent' AND d.sent_at IS NOT NULL AND d.sent_at <= ${before}
        AND NOT EXISTS (
          SELECT 1 FROM turns u WHERE u.thread_id = d.thread_id
            AND (u.status = 'open' OR u.ended_at > ${before})
        )
      ORDER BY d.thread_id, d.rowid
    `;
    // One sent before regent recorded generations may have been handed to it too.
    const rows = sent.filter(
      (row) => row.sent_generation === null || row.sent_generation === running.get(row.thread_id),
    );
    const byThread = new Map<string, StuckThread>();
    for (const row of rows) {
      if (!holdsOneWhileIdle(row.harness)) continue;
      const found = byThread.get(row.thread_id);
      byThread.set(
        row.thread_id,
        found === undefined
          ? {
              threadId: row.thread_id,
              thread: `${row.project}/${row.name}`,
              deliveryIds: [row.delivery_id],
              messages: row.messages,
              sentAt: DateTime.formatIso(DateTime.makeUnsafe(row.sent_at)),
            }
          : {
              ...found,
              deliveryIds: [...found.deliveryIds, row.delivery_id],
              messages: found.messages + row.messages,
            },
      );
    }
    return [...byThread.values()];
  });

  const commands: Record<string, CommandHandler> = {
    // `regent doctor --fix`: checks the Thread as recovery does, settling only what is stuck.
    [DELIVERIES_SETTLE_STUCK]: command(DeliveriesSettleStuck, ({ commandId, threadId }, { now }) =>
      Effect.gen(function* () {
        if (threadId === undefined) {
          return yield* new CommandRejected({ reason: "Name the Thread to settle." });
        }
        const found = (yield* stuck(now)).find((thread) => thread.threadId === threadId);
        const s = yield* phases.snapshot(threadId);
        if (found === undefined || s === undefined || !Phase.takenFromHeadless(s)) {
          return { result: { settling: [] } };
        }
        return {
          effects: [
            checkEffect(commandId, threadId, {
              generation: s.attach.attach_id,
              sentBefore: now - STUCK_AFTER_MS,
            }),
          ],
          result: { settling: found.deliveryIds },
        };
      }),
    ),
    // What the check read: the open turn's end, then a settle of what the TUI holds sent with no
    // turn to take it.
    [ATTACHED_CHECKED]: command(AttachedChecked, ({ commandId, threadId, payload }, { now }) =>
      Effect.gen(function* () {
        if (threadId === undefined) return {};
        const s = yield* phases.snapshotById(threadId, payload.generation);
        if (s === undefined || !Phase.attachedTuiRuns(s)) return {};
        const effects: Array<NewEffect> = [];
        const open = yield* readModel.openTurn(threadId);
        const { ended } = payload;
        if (ended !== undefined && open?.turn_id === ended.turnId) {
          const recorded = yield* ledger.record(commandId, threadId, now, TRANSCRIPT_TURN_END, {
            type: "turn-ended",
            turnId: ended.turnId,
            outcome: "completed",
            ...(ended.finalText === undefined ? {} : { finalText: ended.finalText }),
            humanStopped: false,
            dropped: [],
            read: ended.read,
            // The transcript does not list the background work a Stop hook reports, so a turn
            // that left some replies as if it had none.
            ...(ended.typedByHuman === undefined
              ? {}
              : { typedBy: { [ended.promptId]: ended.typedByHuman ? "human" : "other" } }),
          });
          effects.push(...(recorded.effects ?? []));
        }
        // A turn still running may yet take what it was handed.
        if ((yield* readModel.openTurn(threadId)) !== undefined) return { effects };
        const sent = yield* handedSent(threadId, payload.generation, payload.sentBefore);
        if (sent.length > 0) {
          effects.push(
            settleEffect(commandId, {
              after: "attached",
              generation: payload.generation,
              deliveryIds: sent.map((delivery) => delivery.delivery_id),
              detail: "no turn of the attached TUI took it",
            }),
          );
        }
        return { effects };
      }),
    ),
  };

  const effects: Record<string, EffectHandler> = {
    // Only reads, so a crash mid-check runs it again.
    [ATTACHED_CHECK_EFFECT]: effect(CheckPayload, {
      processBound: false,
      execute: Effect.fn("attachedRecovery.check")(function* ({ threadId, payload }) {
        if (threadId === undefined) return;
        const thread = yield* threadById(threadId);
        if (thread === undefined || thread.archived_at !== null) return;
        const checked = { type: ATTACHED_CHECKED, threadId, payload };
        const open = yield* readModel.openTurn(threadId);
        const reader = harnesses.get(thread.harness)?.transcript?.endedTurn;
        const promptId = open?.prompt_id ?? undefined;
        if (open === undefined || promptId === undefined || reader === undefined) return checked;
        const spec = yield* options.transcriptSpec(thread);
        const ended = spec === undefined ? undefined : yield* reader(spec, promptId);
        if (ended === undefined) {
          const rechecks = payload.rechecks ?? 0;
          return rechecks > 0
            ? again(RECHECK_AFTER, { ...payload, rechecks: rechecks - 1 })
            : checked;
        }
        return {
          ...checked,
          payload: { ...payload, ended: { ...ended, turnId: open.turn_id, promptId } },
        };
      }),
    }),
  };

  const queries: Record<string, QueryHandler> = {
    [DELIVERIES_STUCK]: query(DeliveriesStuck, () =>
      Clock.currentTimeMillis.pipe(Effect.flatMap(stuck)),
    ),
  };

  return { afterRestart, commands, effects, queries };
};
