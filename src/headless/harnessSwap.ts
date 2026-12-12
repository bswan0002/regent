/**
 * Changing a Thread's harness in place (#851, ADR-0025): `regent set --harness`. The Thread
 * keeps its id, so its name, parent, children, Requests, inbox, waits, and workspace stay put. Only
 * its harness, its model settings, and its harness session change.
 *
 * A swap is asked for (`ask`), then settled by the `headless.swap` effect: it stops the outgoing
 * process, and `apply` changes the Thread once nothing holds its lease. With a brief, the outgoing
 * agent first runs one turn to write it. Meanwhile the inbox is held (`swapping`), so what arrives
 * goes to the incoming agent. The pending swap is durable and the effect replay-safe, so a daemon
 * crash anywhere leaves a swap that finishes or is called off.
 *
 * Until the new harness completes a turn, the Thread remembers what it left (`swapped_from`). If the
 * new harness cannot start, `goBack` returns it to that harness and session.
 *
 * Prior art, t3code at commit 73c1866: a provider switch keeps the thread and opens a new native
 * one (`create_with_handoff` in `ProviderSessionTransitionPolicy.ts`), and `ProviderSwitchService.ts`
 * releases the other provider's live sessions. Deviations: t3code renders the earlier conversation
 * into the new session (`ContextHandoffService.ts`); regent gives it only the brief and what Regent
 * keeps for the Thread, as its record has no tool results and a stale transcript costs context.
 * t3code also leaves a failed switch on the new provider; regent goes back, since nobody may be
 * looking at a Thread when it fails.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Phase from "../attach/phase.ts";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import { newEvent } from "../engine/Event.ts";
import { type NewEffect, type NewEvent, stage } from "../engine/Module.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { contextReminder } from "../requests/reminder.ts";
import { hasSubagentsOpen, servedRequests } from "../requests/requests.ts";
import { isLive, type ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import * as Decisions from "./decisions.ts";
import {
  HarnessSwapAsked,
  HarnessSwapCancelled,
  HarnessSwapped,
  MessageFailed,
  PendingSwap,
  SwapOrigin,
  type SwapTarget,
  swapEffect,
  ThreadSeeded,
} from "./decisions.ts";
import type { Inbox } from "./inbox.ts";
import type { TurnRow } from "./readModel.ts";

const BRIEF_ASK = (to: string) =>
  `[regent: The human or an agent is changing this Thread's harness to ${to}. Another agent takes over from you, in a new session: it sees none of this conversation. Regent gives it the Thread's role, its open Requests, and its inbox. Write it a brief of what only you know: the goal, what is done, what is in progress and the next step, decisions and why, what your children are doing, and files or commands that matter. Leave out what it can read in the repository. Your final message is the brief, as you write it. Do no other work in this turn.]`;

const decodePending = Schema.decodeUnknownOption(Schema.fromJsonString(PendingSwap));
const decodeOrigin = Schema.decodeUnknownOption(Schema.fromJsonString(SwapOrigin));

/** The swap the Thread waits for, if any. */
export const pendingSwap = (thread: Pick<ThreadRow, "pending_swap">): PendingSwap | undefined =>
  thread.pending_swap === null
    ? undefined
    : Option.getOrUndefined(decodePending(thread.pending_swap));

/** What the Thread left, until its new harness completes a turn. */
const originOf = (thread: ThreadRow): SwapOrigin | undefined =>
  thread.swapped_from === null
    ? undefined
    : Option.getOrUndefined(decodeOrigin(thread.swapped_from));

const label = (settings: { readonly harness: string; readonly model: string | null }) =>
  settings.model === null ? settings.harness : `${settings.harness} (${settings.model})`;

/** What a swap's effect does next. */
export type SwapStep =
  | { readonly step: "wait" }
  | { readonly step: "apply" }
  | { readonly step: "cancel"; readonly reason: string };

const WAIT: SwapStep = { step: "wait" };

export const make = (
  sql: SqlClient.SqlClient,
  configDir: string,
  harnesses: HarnessRegistry,
  inbox: Inbox,
) => {
  const { readModel, threadById } = Decisions.make(sql);
  const phases = Phase.make(sql);

  /** Whether a turn ran in the Thread's session: the harness it changed to has started then. */
  const started = (threadId: string) =>
    sql`
      SELECT 1 FROM turns t JOIN threads h ON h.thread_id = t.thread_id
      WHERE t.thread_id = ${threadId} AND t.session_ref = h.session_ref LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  /** Why the Thread cannot be swapped now, or undefined when it is idle. */
  const busy = Effect.fn("harnessSwap.busy")(function* (thread: ThreadRow) {
    const threadId = thread.thread_id;
    const lease = yield* readModel.lease(threadId);
    if ((yield* phases.snapshot(threadId)) !== undefined || lease?.holder_kind === "attached") {
      return "it is attached. Close its TUI, or run `regent detach` on it, first";
    }
    if (
      (yield* readModel.openTurn(threadId)) !== undefined ||
      (yield* readModel.unfinishedDeliveries(threadId)).length > 0
    ) {
      return "it is working. Wait until its turn ends, or run `regent stop` on it, first";
    }
    if (thread.session_held !== null) {
      return "its session may still be in use elsewhere, so it is on hold. Send it a Message first";
    }
    const latest = (yield* readModel.recentTurns(threadId, 1))[0];
    if (
      lease !== undefined &&
      (latest?.background_pending === 1 || (yield* hasSubagentsOpen(sql, threadId)))
    ) {
      return "its harness still runs background work, which a swap would end. Wait for it to end first";
    }
    return undefined;
  });

  /** Asks for a swap of an idle Thread; with `brief`, its agent writes one first. */
  const ask = Effect.fn("harnessSwap.ask")(function* (
    commandId: string,
    thread: ThreadRow,
    input: { readonly to: SwapTarget; readonly by: string; readonly brief: boolean },
  ) {
    const { to, by } = input;
    if (!input.brief) {
      return {
        events: [newEvent(HarnessSwapAsked, { to, by })] as Array<NewEvent>,
        effects: [swapEffect(commandId)] as Array<NewEffect>,
      };
    }
    const briefMessage = `${Decisions.BRIEF_MESSAGE}${commandId}`;
    const asked = yield* inbox.continueWith(commandId, thread.thread_id, BRIEF_ASK(label(to)), {
      free: true,
      messageId: briefMessage,
    });
    return {
      events: [newEvent(HarnessSwapAsked, { to, by, brief: briefMessage }), ...asked.events],
      effects: asked.effects,
    };
  });

  /** The turn that wrote the brief, or undefined while or when none did. */
  const briefTurn = (messageId: string) =>
    sql<TurnRow>`
      SELECT t.* FROM turns t JOIN messages m ON m.delivery_id = t.delivery_id
      WHERE m.message_id = ${messageId} ORDER BY t.rowid DESC LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]));

  const next = Effect.fn("harnessSwap.next")(function* (threadId: string) {
    const thread = yield* threadById(threadId);
    const pending = isLive(thread) ? pendingSwap(thread) : undefined;
    if (pending === undefined) return WAIT;
    if (pending.brief === undefined) return { step: "apply" } satisfies SwapStep;
    const turn = yield* briefTurn(pending.brief);
    if (turn === undefined) {
      const status = (yield* readModel.message(pending.brief))?.status;
      return status === "delivering"
        ? WAIT
        : ({
            step: "cancel",
            reason: "Regent could not ask its agent for the brief",
          } satisfies SwapStep);
    }
    if (turn.status === "open") return WAIT;
    if (turn.status !== "completed") {
      return {
        step: "cancel",
        reason: `its agent's brief turn was ${turn.status === "failed" ? "failed by its harness" : "cut off"}`,
      } satisfies SwapStep;
    }
    return (turn.final_text ?? "").trim() === ""
      ? ({ step: "cancel", reason: "its agent wrote no brief" } satisfies SwapStep)
      : ({ step: "apply" } satisfies SwapStep);
  });

  /** What the incoming agent's first prompt opens with. */
  const seedOf = Effect.fn("harnessSwap.seedOf")(function* (
    thread: ThreadRow,
    from: { readonly harness: string; readonly model: string | null },
    brief: string | undefined,
  ) {
    const reminder = yield* contextReminder(
      sql,
      { configDir, harnesses },
      { threadId: thread.thread_id, kind: "reseed" },
    );
    const name = qualifiedName(thread);
    return [
      `[regent] Thread ${name} changed harness from ${label(from)} to ${label(thread)}, and you run it now, in a new session without the earlier conversation. It is the same Thread: its name, parent, children, Requests, inbox, and workspace are yours. \`regent show ${name}\` lists its recent turns and Messages.`,
      ...(brief === undefined
        ? []
        : [
            "",
            "The agent that ran it before you wrote this brief:",
            "<regent-brief>",
            brief,
            "</regent-brief>",
          ]),
      ...(reminder === undefined ? [] : ["", reminder]),
    ].join("\n");
  });

  /** What the agent of a session the Thread returned to is told, when another ran turns meanwhile. */
  const returnedSeed = Effect.fn("harnessSwap.returnedSeed")(function* (away: ThreadRow) {
    const name = qualifiedName(away);
    const reminder = yield* contextReminder(
      sql,
      { configDir, harnesses },
      { threadId: away.thread_id, kind: "reseed" },
    );
    return [
      `[regent] Thread ${name} ran on ${label(away)} for a while, and is back with you in your earlier session. \`regent show ${name}\` lists the turns and Messages you missed.`,
      ...(reminder === undefined ? [] : ["", reminder]),
    ].join("\n");
  });

  /**
   * Changes the harness of the Thread, which no process holds any more, and delivers what waited. It stages as it
   * goes: the seed reads the Thread on its new harness.
   */
  const apply = Effect.fn("harnessSwap.apply")(function* (
    commandId: string,
    threadId: string,
    now: number,
  ) {
    const thread = yield* threadById(threadId);
    const pending = isLive(thread) ? pendingSwap(thread) : undefined;
    if (thread === undefined || pending === undefined) return {};
    if ((yield* readModel.lease(threadId)) !== undefined) {
      return yield* cancel(commandId, threadId, now, "its process did not stop");
    }
    const { to } = pending;
    const ranHere = yield* started(threadId);
    const ran = (yield* readModel.recentTurns(threadId, 1)).length > 0;
    const origin = originOf(thread);
    const back = origin?.harness === to.harness ? origin : undefined;
    const turn = pending.brief === undefined ? undefined : yield* briefTurn(pending.brief);
    // A brief the harness it changed to never read goes on to the next one.
    const brief = turn?.final_text?.trim() ?? origin?.brief;
    const left: SwapOrigin = origin ?? {
      harness: thread.harness,
      model: thread.model,
      effort: thread.effort,
      permissionMode: thread.permission_mode,
      sessionRef: thread.session_ref,
      leftAt: thread.session_left_at,
      seed: thread.session_seed,
    };
    yield* stage([
      newEvent(HarnessSwapped, {
        from: { harness: thread.harness, model: thread.model, sessionRef: thread.session_ref },
        to,
        by: pending.by,
        sessionRef: back?.sessionRef ?? null,
        leftAt: back?.leftAt ?? null,
        origin: back !== undefined ? null : brief === undefined ? left : { ...left, brief },
        ...(pending.failure === undefined ? {} : { failure: pending.failure }),
      }),
      ...(yield* resolveAttention(
        sql,
        {
          threadId,
          kinds: [
            "swap-failed",
            "headless-failure",
            "turn-failed",
            "lost-session",
            "session-diverged",
          ],
        },
        `The Thread changed harness to ${to.harness}.`,
      )),
    ]);
    const moved = yield* threadById(threadId);
    if (back !== undefined) {
      yield* stage([
        newEvent(ThreadSeeded, { text: ranHere ? yield* returnedSeed(thread) : back.seed }),
      ]);
    } else if (ran && moved !== undefined) {
      yield* stage([newEvent(ThreadSeeded, { text: yield* seedOf(moved, thread, brief) })]);
    }
    const effects: Array<NewEffect> = [];
    if (pending.failure !== undefined) {
      const name = qualifiedName(thread);
      const raised = yield* openAttention(sql, commandId, now, {
        kind: "swap-failed",
        threadId,
        causeKey: `swap-failed:${threadId}`,
        summary: `${name} changed harness to ${label(thread)}, which could not start: ${pending.failure}. Regent returned it to ${label(to)}${back?.sessionRef == null ? "" : " and its earlier session"}. Its Messages and Requests are kept.`,
        hint: `Check that ${thread.harness} runs and takes that model (\`regent doctor\`), then run \`regent set ${name} --harness ${thread.harness}\` again. Messaging the Thread clears this.`,
      });
      yield* stage(raised.events);
      // The new harness read the Request's task, so no Message waits that would wake this one.
      if (ranHere && (yield* servedRequests(sql, threadId)).length > 0) {
        const resumed = yield* inbox.continueWith(
          commandId,
          threadId,
          "[regent: Check how far that agent got, finish the Request you serve, and end your turn.]",
          { free: true },
        );
        yield* stage(resumed.events);
        effects.push(...resumed.effects);
      }
    }
    const delivered = yield* inbox.deliver(commandId, threadId, { cause: "harness-swapped" });
    yield* stage(delivered.events);
    return { effects: [...effects, ...delivered.effects] };
  });

  /** Calls the pending swap off: the Thread stays where it is, the user hears why, and it runs on. */
  const cancel = Effect.fn("harnessSwap.cancel")(function* (
    commandId: string,
    threadId: string,
    now: number,
    reason: string,
  ) {
    const thread = yield* threadById(threadId);
    const pending = isLive(thread) ? pendingSwap(thread) : undefined;
    if (thread === undefined || pending === undefined) return {};
    const asked = pending.brief === undefined ? undefined : yield* readModel.message(pending.brief);
    const name = qualifiedName(thread);
    const raised = yield* openAttention(sql, commandId, now, {
      kind: "swap-failed",
      threadId,
      causeKey: `swap-failed:${threadId}`,
      summary: `${name} did not change harness to ${label(pending.to)}, because ${reason}. It stays on ${label(thread)}, with everything it had.`,
      hint: `${pending.brief === undefined ? "Run the same `regent set` again" : "Run the same `regent set` again, without --brief if its agent cannot write one"}. Messaging the Thread clears this.`,
    });
    yield* stage([
      newEvent(HarnessSwapCancelled, { reason }),
      ...(asked?.status === "pending" || asked?.status === "held"
        ? [
            newEvent(MessageFailed, {
              messageIds: [asked.message_id],
              reason: "The swap it was for was called off.",
            }),
          ]
        : []),
      ...raised.events,
    ]);
    const delivered = yield* inbox.deliver(commandId, threadId, { cause: "harness-swapped" });
    yield* stage(delivered.events);
    return { effects: delivered.effects };
  });

  /**
   * The swap that returns a Thread whose new harness could not start to the one it left, or
   * undefined when it is on no trial: its new harness has completed a turn, or a TUI runs it. Its
   * caller puts the Messages back in the inbox.
   */
  const goBack = Effect.fn("harnessSwap.goBack")(function* (
    commandId: string,
    threadId: string,
    failure: string,
  ) {
    const thread = yield* threadById(threadId);
    const origin = isLive(thread) ? originOf(thread) : undefined;
    if (thread === undefined || origin === undefined || thread.pending_swap !== null) {
      return undefined;
    }
    if ((yield* phases.snapshot(threadId)) !== undefined) return undefined;
    const { harness, model, effort, permissionMode } = origin;
    return {
      events: [
        newEvent(HarnessSwapAsked, {
          to: { harness, model, effort, permissionMode },
          by: Decisions.REGENT_SENDER,
          failure,
        }),
      ],
      effects: [swapEffect(commandId)],
    };
  });

  return { busy, ask, next, apply, cancel, goBack, started };
};

export type HarnessSwap = ReturnType<typeof make>;
