/**
 * The context reminder (#44, "Context after compaction and `/clear`"): what a Thread must not
 * lose when its harness compacts or clears its context, or when regent re-seeds a lost session.
 * It holds the role's standing instructions, the create guidance, the Request the Thread
 * serves with its requester, and its open outgoing Requests, each with its responder and first
 * line, those in a batch under the batch and its wake policy (#150). After compaction the task is cut to its first ~2 KB; after `/clear`, a pi new session,
 * or a re-seed it is whole, with a note that the Thread still serves it, since the session no
 * longer holds it at all. Re-delivering it this way keeps the Request open.
 *
 * Each harness's registry entry says how the reminder gets in (`contextReinjection`): Claude's
 * `SessionStart` hook returns it, pi's extension sends it, and the Codex driver's next prompt
 * opens with it. The owning decider calls `contextReminder` and commits nothing of it: it only
 * reads.
 *
 * Prior art, t3code at commit 73c1866: t3code re-sends its orchestration instructions with every
 * turn (`packages/provider-core/src/server/orchestrationInstructions.ts`) and keeps the task in its own thread
 * record, so it needs no reminder after a provider compacts: its Codex adapter only shows the
 * `contextCompaction` item (`CodexAdapterV2.ts:5928-5935,6110-6117`). regent runs the harness's own session, which forgets,
 * so it re-injects at the moment of forgetting instead.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { sessionHoldsRole } from "../harness/HarnessDefinition.ts";
import * as Decisions from "../headless/decisions.ts";
import { type RoleSource, threadRoleBlock } from "../roles/Roles.ts";
import { readThread, readThreads } from "../threads/row.ts";
import { nameSeenFrom } from "../threads/vocabulary.ts";
import { createGuidance, REPLY_HOLD_GUIDANCE } from "./guidance.ts";
import {
  batchesWithSize,
  firstLine,
  openOutgoing,
  recipientsOf,
  type RequestRow,
  servedRequests,
} from "./requests.ts";

/** Why the context is put back: compaction, a cleared or new session, or a re-seeded lost one. */
export type ReminderKind = "compact" | "clear" | "reseed";
/** The kinds an adapter or hook asks for: a re-seed is regent's own. */
export type HarnessReminderKind = Exclude<ReminderKind, "reseed">;

/** What a reminder opens with, and so what marks a seed that is one. */
const REMINDER_OPEN = "<regent-context>";

/**
 * What the Thread's next prompt opens with, or undefined: its stored seed, and, when the seed asks
 * for one, the reminder as it is now, so it names no Request that ended since (#851). A seed that
 * is a compaction's reminder is replaced by the reminder as it is now. `givesRole`:
 * the reminder has the role, so the prompt does not repeat it.
 */
export const seedOpening = Effect.fn("requests.seedOpening")(function* (
  sql: SqlClient.SqlClient,
  roles: RoleSource,
  threadId: string,
) {
  const thread = yield* readThread(sql, threadId);
  if (thread === undefined || thread.session_seed === null) return undefined;
  if (thread.seed_reminds === 0) {
    if (!thread.session_seed.startsWith(REMINDER_OPEN)) {
      return { text: thread.session_seed, givesRole: false };
    }
    // A reminder owed since a compaction is made again, so it holds the role only if the session
    // holding it now lacks it, even after a restart or an edit since (#849).
    const reminder = yield* contextReminder(sql, roles, { threadId, kind: "compact" });
    return reminder === undefined ? undefined : { text: reminder, givesRole: false };
  }
  const reminder = yield* contextReminder(sql, roles, { threadId, kind: "reseed" });
  return {
    text: reminder === undefined ? thread.session_seed : `${thread.session_seed}\n\n${reminder}`,
    givesRole: true,
  };
});

/**
 * The `<regent-role>` block the Thread's session has in its instructions: the one its running
 * process started with, or, with no process running, `current`, which the process the next prompt
 * starts will have.
 */
const sessionRole = (sql: SqlClient.SqlClient, threadId: string, current: string) =>
  sql<{ readonly session_role: string | null }>`
    SELECT session_role FROM leases WHERE thread_id = ${threadId}
  `.pipe(Effect.map((rows) => (rows.length === 0 ? current : rows[0]!.session_role)));

/** How much of the task a reminder after compaction carries (#44: "the task's first ~2 KB"). */
export const COMPACT_TASK_CHARS = 2048;

const OPENING: Record<ReminderKind, string> = {
  compact:
    "[regent: Your context was compacted. This is what Regent keeps for you, so the compaction loses none of it.]",
  clear:
    "[regent: Your session was cleared. This is what Regent keeps for you, so the new session starts with it.]",
  reseed: "[regent: This is what Regent keeps for you, so the new session starts with it.]",
};

/**
 * The reminder for the Thread, or undefined when there is nothing to keep: no role instructions,
 * no Request it serves, and no open Request it sent. The create guidance alone is not worth a
 * reminder, since every adapter already shows it in the agent's instructions, which compaction
 * keeps.
 */
export const contextReminder = Effect.fn("requests.contextReminder")(function* (
  sql: SqlClient.SqlClient,
  /**
   * Where the Thread's role is read from now (#497), and, for the create guidance, the Thread's
   * harness's own subagent tool.
   */
  roles: RoleSource,
  input: { readonly threadId: string; readonly kind: ReminderKind },
) {
  const harnesses = roles.harnesses;
  const thread = yield* readThread(sql, input.threadId);
  if (thread === undefined) return undefined;
  // A session cleared while a seed that reminds is pending leaves the reminder to that seed: the
  // first turn's prompt or hook opens with it, made then (`seedOpening`), so the new session gets
  // the role and the task once (#847).
  if (input.kind === "clear" && thread.session_seed !== null && thread.seed_reminds === 1) {
    return undefined;
  }
  const served = yield* servedRequests(sql, input.threadId);
  const outgoing = yield* openOutgoing(sql, input.threadId);
  const current = threadRoleBlock(roles, thread);
  // A session that holds the role in its own instructions is not told it again: a replacement
  // session starts with the role as it is now (#844), and a running one with the role its
  // process started with, so only a role edited since goes in (#849). A compaction's reminder is
  // made when the next prompt is (`seedOpening`), before that prompt starts any process. A session
  // cleared before any turn took the role leaves it to the first turn's hook, so it gets it once
  // (`Inbox.joinOffer`, #847). A harness that takes an edit live has it in the session before that
  // prompt goes (#848).
  const mode = harnesses.get(thread.harness)?.roleInstructions;
  const role =
    !sessionHoldsRole(mode) || current === undefined
      ? input.kind === "clear" && (yield* Decisions.make(sql).roleDue(input.threadId))
        ? undefined
        : current
      : mode === "live" ||
          input.kind === "reseed" ||
          current === (yield* sessionRole(sql, input.threadId, current))
        ? undefined
        : current;
  if (role === undefined && served.length === 0 && outgoing.length === 0) return undefined;

  const ids = [...served.map((r) => r.requester), ...outgoing.map((r) => r.responder)].filter(
    (id) => id !== "human",
  );
  const rows = yield* readThreads(sql, ids);
  const names = new Map(
    rows.map((row) => [row.thread_id, `"${nameSeenFrom(row, thread.project)}"`]),
  );
  const who = (id: string) => (id === "human" ? "the human" : `Thread ${names.get(id) ?? id}`);

  const parts = [OPENING[input.kind]];
  if (role !== undefined) parts.push(role);
  parts.push(
    `<regent-create-guidance>\n${createGuidance(harnesses.get(thread.harness)?.subagentTool)}\n</regent-create-guidance>`,
  );
  for (const request of served) {
    const whole = input.kind !== "compact" || request.task.length <= COMPACT_TASK_CHARS;
    const task = whole
      ? request.task
      : `${request.task.slice(0, COMPACT_TASK_CHARS)} […] (the rest is in regent_request ${request.request_id})`;
    parts.push(
      [
        `You are ${input.kind === "compact" ? "" : "still "}serving Request ${request.request_id} from ${who(request.requester)}. ${
          // A Request with no recipients has no Reply to speak of (#830).
          recipientsOf(request).length === 0
            ? ""
            : `When you end your turn with nothing outstanding, your final message is sent back as your Reply, so make it your answer; do not send it with regent_send. ${REPLY_HOLD_GUIDANCE} If you can't do the task, call regent_fail with why, instead of replying. `
        }${whole ? "Its task:" : "Its task begins:"}`,
        `<regent-task request="${request.request_id}">`,
        task,
        "</regent-task>",
      ].join("\n"),
    );
  }
  if (outgoing.length > 0) {
    const line = (request: RequestRow, indent: string) =>
      `${indent}- ${request.request_id} (${request.kind}) to ${who(request.responder)}: ${firstLine(request.task)}`;
    const open = new Map<string | null, Array<RequestRow>>();
    for (const request of outgoing) {
      open.set(request.batch_id, [...(open.get(request.batch_id) ?? []), request]);
    }
    const batchIds = [...open.keys()].filter((id) => id !== null);
    const batches = yield* batchesWithSize(sql, batchIds);
    const lines = [
      ...(open.get(null) ?? []).map((request) => line(request, "")),
      ...batches.flatMap((batch) => {
        const members = open.get(batch.batch_id) ?? [];
        const wakes =
          batch.wake_policy === "all"
            ? "Their Replies wake you once, when all have ended."
            : "Each Reply wakes you.";
        return [
          `- Batch ${batch.batch_id}, wake ${batch.wake_policy}: ${members.length} of its ${batch.size} Requests ${members.length === 1 ? "is" : "are"} still open. ${wakes}`,
          ...members.map((member) => line(member, "  ")),
        ];
      }),
    ];
    parts.push(["Your open Requests. Their Replies wake you; don't poll:", ...lines].join("\n"));
  }
  return `${REMINDER_OPEN}\n${parts.join("\n\n")}\n</regent-context>`;
});
