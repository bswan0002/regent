/**
 * Waits (#710): what the waits module records, and what other modules ask of it. A wait is a
 * command regent runs for a Thread until it exits; its end wakes the Thread with a Message
 * regent composes (`endingText`).
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { eventDefinition } from "../engine/Event.ts";
import type { NewEffect } from "../engine/Module.ts";
import type { PendingWait } from "./operations.ts";

/** How a wait ended, as its end records it. */
export const WaitEnding = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("exited"), code: Schema.Number }),
  Schema.Struct({ kind: Schema.Literal("lost"), detail: Schema.String }),
  /** It ran past its timeout, so Regent killed its process group (#715). */
  Schema.Struct({ kind: Schema.Literal("timed-out"), timeoutMs: Schema.Number }),
  /**
   * It was cancelled, so Regent killed its process group (#716). `why` says by whom, such as "you
   * cancelled it" or "the human stopped alpha/a".
   */
  Schema.Struct({ kind: Schema.Literal("cancelled"), why: Schema.String }),
]);

export const WaitStarted = eventDefinition("wait.started", {
  payload: Schema.Struct({
    waitId: Schema.String,
    command: Schema.Array(Schema.String),
    cwd: Schema.String,
    dir: Schema.String,
    logPath: Schema.String,
    statusPath: Schema.String,
    /** Its timeout (#718). Absent from a wait started before it was recorded. */
    timeoutMs: Schema.optionalKey(Schema.Number),
  }),
});

export const WaitSpawned = eventDefinition("wait.spawned", {
  payload: Schema.Struct({ waitId: Schema.String, pid: Schema.Number }),
});

/**
 * Regent is killing the wait (#731), and how it will end: recorded before the signal, so a daemon
 * that stops mid-kill finishes the kill, and the command's death the watch hears ends nothing.
 */
export const WaitKilling = eventDefinition("wait.killing", {
  payload: Schema.Struct({ waitId: Schema.String, ending: WaitEnding }),
});

export const WaitEnded = eventDefinition("wait.ended", {
  payload: Schema.Struct({ waitId: Schema.String, ending: WaitEnding }),
});

export interface WaitRow {
  readonly wait_id: string;
  readonly thread_id: string;
  readonly command_json: string;
  readonly cwd: string;
  readonly dir: string;
  readonly log_path: string;
  readonly status_path: string;
  readonly pid: number | null;
  readonly timeout_ms: number | null;
  readonly started_at: number;
  readonly ended_at: number | null;
  readonly ending: string | null;
  readonly exit_code: number | null;
  /** How Regent's kill of it will end it (#731), as JSON, once a kill has begun. */
  readonly kill_ending: string | null;
}

export const waitById = (sql: SqlClient.SqlClient, waitId: string) =>
  sql<WaitRow>`SELECT * FROM waits WHERE wait_id = ${waitId}`.pipe(Effect.map((rows) => rows[0]));

/**
 * Whether the Thread has a wait pending (#714): its command still runs, or its return Message has
 * not yet reached the Thread. A pending wait holds the Thread's Reply, as an open outgoing Request
 * does, so the Reply waits for the turn that reads how the wait ended. A stopped Thread's inbox
 * waits for the user (#716), so the Message of a wait its stop cancelled holds nothing: the stop
 * cancelled the Request it served, and the Thread reads like any other stopped one.
 */
export const hasPendingWait = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<boolean, SqlError> =>
  sql`SELECT 1 WHERE EXISTS (${pendingWaitQuery(sql, threadId)})`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

/** The Fleet correlates the same predicate with the outer Thread row. */
export const pendingWaitQuery = (
  sql: SqlClient.SqlClient,
  threadId: string | ReturnType<typeof sql.literal>,
) =>
  sql`
    SELECT 1 FROM waits WHERE thread_id = ${threadId} AND ended_at IS NULL
    UNION ALL
    SELECT 1 FROM messages
    WHERE thread_id = ${threadId} AND sender LIKE ${`${WAIT_SENDER_PREFIX}%`}
      AND status IN ('pending', 'held', 'delivering')
      AND NOT EXISTS (
        SELECT 1 FROM inbox_holds WHERE thread_id = ${threadId} AND reason = 'stopped'
      )
    LIMIT 1
  `;

/** The Thread's pending waits (#718), oldest first: those whose command has not yet ended. */
export const pendingWaits = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<ReadonlyArray<PendingWait>, SqlError> =>
  sql<WaitRow>`
    SELECT * FROM waits WHERE thread_id = ${threadId} AND ended_at IS NULL
    ORDER BY started_at, rowid
  `.pipe(Effect.map((rows) => rows.map(waitView)));

export const waitView = (row: WaitRow): PendingWait => ({
  id: row.wait_id,
  command: commandOf(row),
  startedAt: DateTime.formatIso(DateTime.makeUnsafe(row.started_at)),
  timeoutMs: row.timeout_ms,
  logPath: row.log_path,
});

/** Every wait id starts with it, and no Request or batch id does, so `regent_cancel` tells them apart. */
export const WAIT_ID_PREFIX = "wait-";

/** The effect that cancels a wait (#716): it kills the wait's process group, then ends it. */
export const WAIT_CANCEL_EFFECT = "wait.cancel";

/** One queue per Thread for its waits' effects, apart from its own: a cancel runs after its spawn. */
export const waitQueueOf = (threadId: string): string => `waits:${threadId}`;

/** The effect that cancels one wait. One per wait: a second cancel of it adds nothing. */
export const cancelWaitEffect = (
  wait: { readonly wait_id: string; readonly thread_id: string },
  why: string,
): NewEffect => ({
  id: `wait-cancel:${wait.wait_id}`,
  type: WAIT_CANCEL_EFFECT,
  threadId: waitQueueOf(wait.thread_id),
  payload: { waitId: wait.wait_id, why },
});

/**
 * The effects that cancel each of the Thread's pending waits, for a stop or archive of it (#716).
 * A wait belongs to its Thread, not to a Request, so only these end it before its command does.
 */
export const cancelWaitsOf = (
  sql: SqlClient.SqlClient,
  threadId: string,
  why: string,
): Effect.Effect<ReadonlyArray<NewEffect>, SqlError> =>
  sql<Pick<WaitRow, "wait_id" | "thread_id">>`
    SELECT wait_id, thread_id FROM waits WHERE thread_id = ${threadId} AND ended_at IS NULL
    ORDER BY started_at, wait_id
  `.pipe(Effect.map((rows) => rows.map((row) => cancelWaitEffect(row, why))));

export const commandOf = (row: WaitRow): ReadonlyArray<string> =>
  JSON.parse(row.command_json) as ReadonlyArray<string>;

/** A wait's return Message comes from its own sender, which no Thread or person has. */
const WAIT_SENDER_PREFIX = "wait:";

export const waitSenderOf = (waitId: string): string => `${WAIT_SENDER_PREFIX}${waitId}`;

/** The wait id a wait's sender names. */
export const waitIdOfSender = (sender: string): string => sender.slice(WAIT_SENDER_PREFIX.length);

/** Whether a Message's sender is a wait: regent wrote it, as it writes a continuation. */
export const isWaitSender = (sender: string): boolean => sender.startsWith(WAIT_SENDER_PREFIX);

/** An argument as a shell would read it back: bare when it is safe, else single-quoted. */
const shellWord = (word: string) =>
  /^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** The command as one line, for a person or an agent to read. */
export const commandLine = (argv: ReadonlyArray<string>): string => argv.map(shellWord).join(" ");

/** `45s`, `4m 12s`, or `1h 3m`. */
export const durationText = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/** The body of the Message that wakes a Thread when its wait ends. */
export const endingText = (end: {
  readonly waitId: string;
  readonly command: ReadonlyArray<string>;
  readonly ending: typeof WaitEnding.Type;
  readonly durationMs: number;
  readonly tail: string;
  readonly logPath: string;
}): string => {
  const ran = durationText(end.durationMs);
  const how =
    end.ending.kind === "exited"
      ? `exited with code ${end.ending.code} after ${ran}`
      : end.ending.kind === "timed-out"
        ? `timed out after ${ran}, so Regent killed its process group`
        : end.ending.kind === "cancelled"
          ? `was cancelled after ${ran} (${end.ending.why}), so Regent killed its process group`
          : `was lost after ${ran}. ${end.ending.detail.replace(/\.$/u, "")}`;
  const tail =
    end.tail.trim() === "" ? "It wrote no output." : `The end of its output:\n${end.tail}`;
  return [
    `[regent: Your wait ${end.waitId} ended. \`${commandLine(end.command)}\` ${how}.]`,
    tail,
    `Its full output is in ${end.logPath}.`,
  ].join("\n\n");
};
