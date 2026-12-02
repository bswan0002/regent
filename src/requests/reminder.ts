/**
 * The context reminder (#44, "Context after compaction and `/clear`"): what a Thread must not
 * lose when its Harness compacts or clears its context, or when regent re-seeds a lost session.
 * It holds the Role's standing instructions, the Delegate guidance, the Request the Thread
 * serves with its requester, and its open outgoing Requests, each with its responder and first
 * line, grouped under the open Batch they were sent in with its Wake policy (#150). After compaction the task is cut to its first ~2 KB; after `/clear`, a pi new session,
 * or a re-seed it is whole, with a note that the Thread still serves it, since the session no
 * longer holds it at all. Re-delivering it this way keeps the Request open.
 *
 * Each Harness's registry entry says how the reminder gets in (`contextReinjection`): Claude's
 * `SessionStart` hook returns it, pi's extension sends it, and the Codex Driver's next prompt
 * opens with it. The owning decider calls `contextReminder` and commits nothing of it: it only
 * reads.
 *
 * Prior art, t3code at commit 73c1866: t3code re-sends its orchestration instructions with every
 * turn (`packages/provider-core/src/server/orchestrationInstructions.ts`) and keeps the task in its own thread
 * record, so it needs no reminder after a provider compacts: its Codex adapter only shows the
 * `contextCompaction` item (`CodexAdapterV2.ts:5928-5935,6110-6117`). regent runs the Harness's own session, which forgets,
 * so it re-injects at the moment of forgetting instead.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { roleBlock } from "../roles/Roles.ts";
import type { WakePolicy } from "../threads/operations.ts";
import { delegateGuidance } from "./guidance.ts";
import { firstLine, type RequestRow, servedRequests } from "./requests.ts";

/** Why the context is put back: compaction, a cleared or new session, or a re-seeded lost one. */
export type ReminderKind = "compact" | "clear" | "reseed";
/** The kinds an Adapter or hook asks for: a re-seed is regent's own. */
export type HarnessReminderKind = Exclude<ReminderKind, "reseed">;

/** How much of the task a reminder after compaction carries (#44: "the task's first ~2 KB"). */
export const COMPACT_TASK_CHARS = 2048;

const OPENING: Record<ReminderKind, string> = {
  compact:
    "[regent: Your context was compacted. This is what regent keeps for you, so the compaction loses none of it.]",
  clear:
    "[regent: Your session was cleared. This is what regent keeps for you, so the new session starts with it.]",
  reseed: "[regent: This is what regent keeps for you, so the new session starts with it.]",
};

/**
 * The reminder for the Thread, or undefined when there is nothing to keep: no Role instructions,
 * no Request it serves, and no open Request it sent. The Delegate guidance alone is not worth a
 * reminder, since every Adapter already shows it in the agent's instructions, which compaction
 * keeps.
 */
export const contextReminder = Effect.fn("requests.contextReminder")(function* (
  sql: SqlClient.SqlClient,
  /** For the Delegate guidance: the Thread's Harness's own subagent tool. */
  harnesses: HarnessRegistry,
  input: { readonly threadId: string; readonly kind: ReminderKind },
) {
  const thread = (yield* sql<{
    readonly project: string;
    readonly harness: string;
    readonly role: string | null;
    readonly role_instructions: string | null;
  }>`
    SELECT project, harness, role, role_instructions FROM threads
    WHERE thread_id = ${input.threadId}
  `)[0];
  if (thread === undefined) return undefined;
  const served = yield* servedRequests(sql, input.threadId, []);
  const outgoing = yield* sql<RequestRow>`
    SELECT * FROM requests WHERE requester = ${input.threadId} AND state = 'open' ORDER BY rowid
  `;
  const role =
    thread.role !== null && thread.role_instructions !== null
      ? roleBlock(thread.role, thread.role_instructions)
      : undefined;
  if (role === undefined && served.length === 0 && outgoing.length === 0) return undefined;

  const ids = [...served.map((r) => r.requester), ...outgoing.map((r) => r.responder)].filter(
    (id) => id !== "ben",
  );
  const rows =
    ids.length === 0
      ? []
      : yield* sql<{ readonly thread_id: string; readonly project: string; readonly name: string }>`
          SELECT thread_id, project, name FROM threads WHERE ${sql.in("thread_id", ids)}
        `;
  const names = new Map(
    rows.map((row) => [
      row.thread_id,
      row.project === thread.project ? `"${row.name}"` : `"${row.project}/${row.name}"`,
    ]),
  );
  const who = (id: string) => (id === "ben" ? "the human" : `Thread ${names.get(id) ?? id}`);

  const parts = [OPENING[input.kind]];
  if (role !== undefined) parts.push(role);
  parts.push(
    `<regent-delegate-guidance>\n${delegateGuidance(harnesses.get(thread.harness)?.subagentTool)}\n</regent-delegate-guidance>`,
  );
  for (const request of served) {
    const whole = input.kind !== "compact" || request.task.length <= COMPACT_TASK_CHARS;
    const task = whole
      ? request.task
      : `${request.task.slice(0, COMPACT_TASK_CHARS)} […] (the rest is in regent_request ${request.request_id})`;
    parts.push(
      [
        `You are ${input.kind === "compact" ? "" : "still "}serving Request ${request.request_id} from ${who(request.requester)}. When you end your turn with nothing outstanding, your final message is sent back as your Reply, so make it your answer; do not send it with regent_send. ${whole ? "Its task:" : "Its task begins:"}`,
        `<regent-task request="${request.request_id}">`,
        task,
        "</regent-task>",
      ].join("\n"),
    );
  }
  if (outgoing.length > 0) {
    const line = (request: RequestRow, indent: string) =>
      `${indent}- ${request.request_id} (${request.kind}) to ${who(request.responder)}: ${firstLine(request.task)}`;
    const batchIds = [
      ...new Set(outgoing.flatMap((r) => (r.batch_id === null ? [] : [r.batch_id]))),
    ];
    const batches = new Map(
      (batchIds.length === 0
        ? []
        : yield* sql<{
            readonly batch_id: string;
            readonly wake_policy: WakePolicy;
            readonly size: number;
          }>`
            SELECT b.batch_id, b.wake_policy, COUNT(*) AS size
            FROM batches b JOIN requests r ON r.batch_id = b.batch_id
            WHERE ${sql.in("b.batch_id", batchIds)}
            GROUP BY b.batch_id
          `
      ).map((batch) => [batch.batch_id, batch]),
    );
    // A Batch is listed where its first open Request falls, with its open Requests beneath it.
    const lines = outgoing.flatMap((request) => {
      if (request.batch_id === null) return [line(request, "")];
      const batch = batches.get(request.batch_id);
      if (batch === undefined) return [line(request, "")];
      const members = outgoing.filter((r) => r.batch_id === request.batch_id);
      if (members[0] !== request) return [];
      const open = `${members.length} of its ${batch.size} Requests ${members.length === 1 ? "is" : "are"} still open`;
      const wakes =
        batch.wake_policy === "all"
          ? "Their Replies Wake you once, when all have ended."
          : "Each Reply Wakes you.";
      return [
        `- Batch ${batch.batch_id}, wake ${batch.wake_policy}: ${open}. ${wakes}`,
        ...members.map((member) => line(member, "  ")),
      ];
    });
    parts.push(["Your open Requests. Their Replies Wake you; don't poll:", ...lines].join("\n"));
  }
  return `<regent-context>\n${parts.join("\n\n")}\n</regent-context>`;
});
