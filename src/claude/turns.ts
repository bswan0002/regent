/**
 * Claude's two reports of its turns, translated for the Turn ledger (#96, ADR-0007): the adapter
 * plugin's hooks, and a headless process's SDK `result`. The rules are
 * `../headless/TurnLedger.ts`'s; this file states only what each report means.
 *
 * Hooks (#5): `UserPromptSubmit` opens a turn keyed by `prompt_id`, `Stop` closes it with
 * `last_assistant_message`, `Interrupt` closes it as interrupted (Claude Code 2.1.335 and later,
 * #494), and a turn still open at the next prompt or at `SessionEnd` was interrupted. A hook proves it belongs to the lease holder with the launch's token and the
 * holder's session id, so a nested `claude` that inherited the env cannot pass for the Thread
 * (amendment 4). Hooks fire the same in a headless process and an attached TUI, so one
 * translator serves both.
 *
 * The SDK result cross-checks the hooks, which are trusted: it closes a turn whose `Stop` was
 * lost, records one no hook reported, and fails a turn Claude reported to its hooks as a success
 * after an API error (amendment 7). A disagreement is logged (#1, "Turn ledger").
 *
 * - An interrupt in an attached TUI (Esc, a declined permission, a rewind) fires `Interrupt`, which
 *   ends the turn as `interrupted` and delivers what waits, as to an idle Thread (#494). Only an
 *   attached holder's counts: headless, the SDK result reports the interrupt. Claude Code before
 *   2.1.335 fires no hook for it, so there the turn stays open (the Thread shows `working`) until
 *   the next prompt cuts it or `SessionEnd` reads Claude's marker, and Waiting Messages stay in
 *   the inbox meanwhile, as amendment 11 asks after the user's stop.
 * - A Claude `/clear` fires `SessionEnd{reason:"clear"}` on the old session, then
 *   `SessionStart{source:"clear"}` with a new id (observed on Claude Code 2.1.333; `/compact`
 *   keeps the id). The Thread follows the new id only when its own session ended that way under
 *   the same lease generation (#14).
 *
 * t3code reads turn boundaries from the Agent SDK stream only (`ClaudeAdapterV2.ts`, commit
 * 73c1866); regent reads hooks so that one path serves headless and attached sessions.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import {
  CommandRejected,
  command,
  type Decision,
  type NewEvent,
  stage,
  Staging,
} from "../engine/Module.ts";
import { commandOperation, type ResultOf } from "../engine/Operation.ts";
import {
  SessionEnding,
  SubagentEnded,
  SubagentStarted,
  type ThreadRow,
  TurnChecked,
} from "../headless/decisions.ts";
import { hashToken } from "../headless/launchToken.ts";
import { isAccepted, type TurnRow } from "../headless/readModel.ts";
import { TURN_RESULT, TurnResult, type TurnResultPayload } from "../headless/reports.ts";
import type { TurnOutcome, TurnSource, TurnTranslator, TypedBy } from "../headless/TurnLedger.ts";
import { contextReminder, type HarnessReminderKind } from "../requests/reminder.ts";
import * as Requests from "../requests/requests.ts";
import { claudeFailure } from "./failure.ts";
import { CLAUDE_HOOK, hookString, isHookEvent } from "./hooks.ts";
import { recordModel } from "../threads/modelRecorded.ts";
import { claudeTurnOrigin, unstartedTurnOrigin } from "./turnOrigin.ts";
import { channelDeliveryId } from "./channelWrapper.ts";

/**
 * Claude raises approvals it never withdraws, so a pending one expires with its turn
 * (amendment 9 of #1), and the user's typed prompt reads like a scheduled wakeup until its transcript
 * row says otherwise (#10).
 */
const CLAUDE_HOOKS: TurnSource = {
  idleHoldsNothing: false,
  settlesApprovals: false,
  confirmsHumanAtEnd: true,
  endCheckedLater: false,
};
/** A headless process's hooks: its SDK result follows each Stop and decides the Reply. */
const CLAUDE_HEADLESS_HOOKS: TurnSource = { ...CLAUDE_HOOKS, endCheckedLater: true };
/** The SDK result, which is the check. */
/** The SDK result: the check itself, with no account of who typed a prompt. */
const CLAUDE_RESULT: TurnSource = { ...CLAUDE_HOOKS, confirmsHumanAtEnd: false };

/** The lease holder's Claude session started: its `SessionStart` hook. Nothing projects it. */
const SessionStarted = eventDefinition("claude.session-started", {
  payload: Schema.Struct({ sessionId: Schema.String, source: Schema.NullOr(Schema.String) }),
});

const HookPayload = Schema.Struct({
  event: Schema.String,
  token: Schema.String,
  input: Schema.Unknown,
  /** What the session's transcript said when the hook came (`transcript.ts`). */
  transcript: Schema.optionalKey(
    Schema.Struct({
      origins: Schema.Record(Schema.String, Schema.String),
      userInterrupted: Schema.Boolean,
      /** Absent from a command recorded before #553. */
      absorbed: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});

/** A Claude hook event. Its result's `hookOutput` is what the hook script prints. */
const ClaudeHook = commandOperation(CLAUDE_HOOK, {
  payload: HookPayload,
  result: Schema.NullOr(Schema.Struct({ hookOutput: Schema.optionalKey(Schema.Unknown) })),
});

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/** How each hook that ends a turn ends it. */
const OUTCOME_OF = {
  Stop: "completed",
  StopFailure: "failed",
  Interrupt: "interrupted",
} as const satisfies Record<string, TurnOutcome>;

/** The transcript's rows as the ledger reads them: `human` is the user typing. */
const typedBy = (transcript: typeof HookPayload.Type.transcript): TypedBy | undefined =>
  transcript === undefined
    ? undefined
    : Object.fromEntries(
        Object.entries(transcript.origins).map(([promptId, origin]) => [
          promptId,
          origin === "human" ? "human" : "other",
        ]),
      );

export const claudeTurns: TurnTranslator = ({
  sql,
  decisions,
  inbox,
  ledger,
  harnesses,
  configDir,
}) => {
  const { readModel, threadById } = decisions;

  const leaseToken = (threadId: string) =>
    sql<{
      readonly token_hash: string | null;
      readonly holder_kind: string;
      readonly generation: string;
    }>`
      SELECT token_hash, holder_kind, generation FROM leases WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]));

  /**
   * The delivery a Claude prompt carries: one regent sent whose stored text it holds (#383), or
   * else the sent one its channel wrapper names (#463). Stored text, not a render from today's
   * tables, survives a sender renamed or a Request ended since the send; the wrapper survives
   * Claude Code changing the text. A delivery not yet sent matches neither.
   */
  const deliveryForPrompt = Effect.fn("claudeTurns.deliveryForPrompt")(function* (
    threadId: string,
    prompt: string,
  ) {
    const unfinished = yield* readModel.unfinishedDeliveries(threadId);
    const carried = unfinished.find((delivery) => {
      const text = delivery.sent_text?.trim();
      return text !== undefined && text !== "" && prompt.includes(text);
    });
    if (carried !== undefined) return carried.delivery_id;
    const named = channelDeliveryId(prompt);
    return unfinished.find(
      (delivery) => delivery.status === "sent" && delivery.delivery_id === named,
    )?.delivery_id;
  });

  /**
   * The read of each sent delivery that the turn's transcript shows Claude Code took into the
   * running turn (`absorbedDeliveries`). Such a delivery starts no turn, so nothing else reads it.
   */
  const readAbsorbed = Effect.fn("claudeTurns.readAbsorbed")(function* (
    threadId: string,
    payload: typeof HookPayload.Type,
  ) {
    const absorbed = new Set(payload.transcript?.absorbed ?? []);
    if (absorbed.size === 0) return [];
    const sent = (yield* readModel.unfinishedDeliveries(threadId)).filter(
      (delivery) => delivery.status === "sent" && absorbed.has(delivery.delivery_id),
    );
    const events: Array<NewEvent> = [];
    for (const delivery of sent) events.push(...(yield* inbox.read(delivery.delivery_id)));
    return events;
  });

  /**
   * What a `SessionStart` hook prints for Claude Code after compaction or `/clear`: the context
   * reminder as `additionalContext` (#44, "Context after compaction and `/clear`"). The hook
   * script prints the result's `hookOutput`, and a replayed hook gets the same one.
   */
  const sessionStartOutput = Effect.fn("claudeTurns.sessionStartOutput")(function* (
    thread: ThreadRow,
    kind: HarnessReminderKind,
  ) {
    // Only a harness whose registry entry puts the context back through a hook.
    if (harnesses.get(thread.harness)?.contextReinjection !== "hook") return {};
    const reminder = yield* contextReminder(
      sql,
      { configDir, harnesses },
      {
        threadId: thread.thread_id,
        kind,
      },
    );
    if (reminder === undefined) return {};
    return {
      result: {
        hookOutput: {
          hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: reminder },
        },
      },
    };
  });

  const decideHook: (
    commandId: string,
    threadId: string,
    payload: typeof HookPayload.Type,
    now: number,
  ) => Effect.Effect<Decision<ResultOf<typeof ClaudeHook>>, CommandRejected | SqlError, Staging> =
    Effect.fn("claudeTurns.decideHook")(function* (commandId, threadId, payload, now) {
      const { event, input } = payload;
      if (!isHookEvent(event)) return {};
      const thread = yield* threadById(threadId);
      if (thread === undefined || thread.archived_at !== null) {
        return yield* reject("The hook's Thread is unknown or archived.");
      }
      const lease = yield* leaseToken(threadId);
      if (lease?.token_hash == null || lease.token_hash !== hashToken(payload.token)) {
        return yield* reject("The hook's token does not belong to the Thread's lease holder.");
      }
      const sessionId = hookString(input, "session_id");
      if (sessionId === undefined) return yield* reject("The hook reported no session_id.");
      // A nested `claude` started from the agent's shell inherits the env, token included, but
      // runs its own session, and fires its own SessionStarts. So the Thread follows a new
      // session only when its own session just ended for `/clear` under this lease (#14).
      const source = hookString(input, "source");
      if (
        event === "SessionStart" &&
        sessionId !== thread.session_ref &&
        source === "clear" &&
        thread.session_ref !== null &&
        thread.session_ending === thread.session_ref &&
        thread.session_ending_generation === lease.generation
      ) {
        const output = yield* sessionStartOutput(thread, "clear");
        const changed = yield* ledger.record(commandId, threadId, now, CLAUDE_HOOKS, {
          type: "session-changed",
          sessionRef: sessionId,
        });
        yield* stage([newEvent(SessionStarted, { sessionId, source })]);
        return { ...changed, ...output };
      }
      if (sessionId !== thread.session_ref) {
        return yield* reject(
          `The hook's session ${sessionId} is not the Thread's session, so it is another claude.`,
        );
      }
      const attached = lease.holder_kind === "attached";
      const turnSource = lease.holder_kind === "headless" ? CLAUDE_HEADLESS_HOOKS : CLAUDE_HOOKS;
      const record = (turnInput: Parameters<typeof ledger.record>[4]) =>
        ledger.record(commandId, threadId, now, turnSource, turnInput);
      const promptId = hookString(input, "prompt_id");
      switch (event) {
        case "SessionStart": {
          // `/compact` keeps the session, so its SessionStart lands here.
          const output = source === "compact" ? yield* sessionStartOutput(thread, "compact") : {};
          yield* stage([
            newEvent(SessionStarted, { sessionId, source: source ?? null }),
            // A TUI born with no model names the one it runs (#245).
            ...recordModel(thread, hookString(input, "model")),
          ]);
          return output;
        }
        case "UserPromptSubmit": {
          if (promptId === undefined) return {};
          const prompt = hookString(input, "prompt") ?? "";
          const deliveryId = yield* deliveryForPrompt(threadId, prompt);
          const origin = claudeTurnOrigin({
            prompt,
            delivered: deliveryId !== undefined,
            attached,
          });
          // The quiet Messages waiting join this turn as context the hook adds (#227), read
          // as the turn found the inbox: the user starting it may release a held Message.
          const joined = yield* inbox.joinPrompt(commandId, threadId);
          const started = yield* record({
            type: "turn-started",
            turnId: `${threadId}:${promptId}`,
            ...(deliveryId === undefined ? {} : { deliveryId }),
            byHuman: origin === "human",
            origin,
            promptId,
            ...withTypedBy(payload),
          });
          yield* stage(joined.events);
          return {
            effects: [...(started.effects ?? []), ...joined.effects],
            ...(joined.text === undefined
              ? {}
              : {
                  result: {
                    hookOutput: {
                      hookSpecificOutput: {
                        hookEventName: "UserPromptSubmit",
                        additionalContext: joined.text,
                      },
                    },
                  },
                }),
          };
        }
        case "Stop":
        case "StopFailure":
        case "Interrupt": {
          if (promptId === undefined) return {};
          // Headless, the SDK result reports an interrupt, and reads whether regent asked for it
          // (`ClaudeDriver.readResult`): the hook, which an SDK `interrupt()` fires too, adds
          // nothing there.
          if (event === "Interrupt" && !attached) return {};
          const finalText = hookString(input, "last_assistant_message");
          // Deliveries the turn took in mid-turn were read in it (#553). Staged before its end,
          // which then delivers what waited behind them.
          if (attached) yield* stage(yield* readAbsorbed(threadId, payload));
          // A turn whose UserPromptSubmit never arrived (`unstartedTurnOrigin`) took the
          // delivery Claude accepted, if one waited.
          const sent = (yield* readModel.unfinishedDeliveries(threadId)).find(isAccepted);
          return yield* record({
            type: "turn-ended",
            turnId: `${threadId}:${promptId}`,
            outcome: OUTCOME_OF[event],
            ...(finalText === undefined ? {} : { finalText }),
            ...(event === "StopFailure"
              ? { failure: claudeFailure(hookString(input, "error")) }
              : {}),
            // An interrupt holds nothing: what waits is delivered as to an idle Thread (#494).
            humanStopped: false,
            dropped: [],
            backgroundPending: Requests.backgroundHolds(
              (input as { readonly background_tasks?: unknown }).background_tasks,
            ),
            ...withTypedBy(payload),
            started: {
              origin: unstartedTurnOrigin({
                delivered: sent !== undefined,
                attached,
                transcriptOrigin: payload.transcript?.origins[promptId],
              }),
              ...(sent === undefined ? {} : { deliveryId: sent.delivery_id }),
              promptId,
              cutsOpen: true,
            },
          });
        }
        case "SessionEnd": {
          const clear = hookString(input, "reason") === "clear";
          // An attached TUI closing (#10, detach): a turn the user stopped with Esc left Claude's
          // marker. A turn with no marker died mid-turn, and detach continues it headless.
          const closing = attached && !clear;
          const humanStopped = payload.transcript?.userInterrupted === true;
          const ended = yield* record({
            type: "session-ended",
            humanStopped: closing && humanStopped,
            keepsTurnOpen: closing && !humanStopped,
            ...withTypedBy(payload),
          });
          // `/clear`: the SessionStart that follows carries the session's successor.
          if (clear) {
            yield* stage([
              newEvent(SessionEnding, { sessionRef: sessionId, generation: lease.generation }),
            ]);
          }
          return ended;
        }
        case "PermissionRequest":
          // Claude withdraws a request a hook answers, so this hook never answers (amendment 9
          // of #1). Headless, `canUseTool` reports the request; attached, the TUI asks the user.
          return {};
        case "SubagentStart": {
          const agentId = hookString(input, "agent_id");
          if (agentId === undefined) return {};
          const known = yield* sql`
            SELECT 1 FROM subagents WHERE thread_id = ${threadId} AND agent_id = ${agentId}
          `;
          if (known.length > 0) return {};
          yield* stage([
            newEvent(SubagentStarted, {
              agentId,
              agentType: hookString(input, "agent_type") ?? "",
            }),
          ]);
          return {};
        }
        case "SubagentStop": {
          // Claude fires SubagentStops for internal forks it never started (turn spike, A3e).
          const agentId = hookString(input, "agent_id");
          if (agentId === undefined) return {};
          const started = yield* sql`
            SELECT 1 FROM subagents
            WHERE thread_id = ${threadId} AND agent_id = ${agentId} AND ended_at IS NULL
          `;
          if (started.length === 0) return {};
          yield* stage([newEvent(SubagentEnded, { agentId })]);
          return {};
        }
      }
    });

  /**
   * The SDK result, as the check of the turn the hooks recorded: the newest unchecked turn,
   * unless that is the next turn, already open with another delivery.
   */
  const decideResult: (
    commandId: string,
    threadId: string,
    payload: typeof TurnResultPayload.Type,
    now: number,
  ) => Effect.Effect<Decision, CommandRejected | SqlError, Staging> = Effect.fn(
    "claudeTurns.decideResult",
  )(function* (commandId, threadId, payload, now) {
    const claimed = new Set(payload.deliveryIds);
    const record = (turnInput: Parameters<typeof ledger.record>[4]) =>
      ledger.record(commandId, threadId, now, CLAUDE_RESULT, turnInput);
    const checked = (turnId: string) => stage([newEvent(TurnChecked, { turnId })]);
    const unchecked = yield* sql<TurnRow>`
        SELECT * FROM turns WHERE thread_id = ${threadId} AND result_checked = 0
        ORDER BY rowid DESC LIMIT 2
      `;
    const target = unchecked.find(
      (turn) =>
        turn.status !== "open" || turn.delivery_id === null || claimed.has(turn.delivery_id),
    );
    const ended = {
      type: "turn-ended",
      outcome: payload.outcome,
      ...(payload.finalText === undefined ? {} : { finalText: payload.finalText }),
      ...(payload.failure === undefined ? {} : { failure: payload.failure }),
      humanStopped: false,
      dropped: [],
      read: payload.deliveryIds,
    } as const;
    if (target === undefined) {
      yield* Effect.logWarning(
        "No hook recorded a headless Claude turn; recording it from the result",
        { threadId },
      );
      const turnId = `${threadId}:result:${commandId}`;
      const deliveryId = payload.deliveryIds[0];
      const recorded = yield* record({
        ...ended,
        turnId,
        started: {
          origin: deliveryId === undefined ? "harness" : "regent",
          ...(deliveryId === undefined ? {} : { deliveryId }),
          cutsOpen: false,
        },
      });
      yield* checked(turnId);
      return recorded;
    }
    if (target.status === "open") {
      // An interrupted turn fires no hook (turn spike, A3); any other end should have.
      if (payload.outcome !== "interrupted") {
        yield* Effect.logWarning("A headless Claude turn ended with no Stop hook", {
          threadId,
          turnId: target.turn_id,
        });
      }
      const recorded = yield* record({ ...ended, turnId: target.turn_id });
      yield* checked(target.turn_id);
      return recorded;
    }
    if (
      target.status !== payload.outcome &&
      !(target.status === "completed" && payload.outcome === "failed")
    ) {
      yield* Effect.logWarning("The SDK result disagrees with the hooks; trusting the hooks", {
        threadId,
        turnId: target.turn_id,
        hooks: target.status,
        result: payload.outcome,
      });
    }
    const recorded = yield* record({
      type: "turn-checked",
      turnId: target.turn_id,
      outcome: payload.outcome,
      ...(payload.failure === undefined ? {} : { failure: payload.failure }),
      read: payload.deliveryIds,
    });
    yield* checked(target.turn_id);
    return recorded;
  });

  return {
    [CLAUDE_HOOK]: command(ClaudeHook, ({ commandId, threadId, payload }, { now }) =>
      threadId === undefined
        ? reject("A hook event needs a Thread.")
        : decideHook(commandId, threadId, payload, now),
    ),
    [TURN_RESULT]: command(TurnResult, ({ commandId, threadId, payload }, { now }) =>
      threadId === undefined ? Effect.succeed({}) : decideResult(commandId, threadId, payload, now),
    ),
  };
};

const withTypedBy = (payload: typeof HookPayload.Type) => {
  const typed = typedBy(payload.transcript);
  return typed === undefined ? {} : { typedBy: typed };
};
