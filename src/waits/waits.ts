/**
 * Waits (#710): what the waits module records, and what other modules ask of it. A wait is a
 * command regent runs for a Thread until it exits; its end wakes the Thread with a Message
 * regent composes (`endingText`).
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { eventDefinition } from "../engine/Event.ts";

/** How a wait ended, as its end records it. */
export const WaitEnding = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("exited"), code: Schema.Number }),
  Schema.Struct({ kind: Schema.Literal("lost"), detail: Schema.String }),
  /** It ran past its timeout, so Regent killed its process group (#715). */
  Schema.Struct({ kind: Schema.Literal("timed-out"), timeoutMs: Schema.Number }),
]);

export const WaitStarted = eventDefinition("wait.started", {
  payload: Schema.Struct({
    waitId: Schema.String,
    command: Schema.Array(Schema.String),
    cwd: Schema.String,
    dir: Schema.String,
    logPath: Schema.String,
    statusPath: Schema.String,
  }),
});

export const WaitSpawned = eventDefinition("wait.spawned", {
  payload: Schema.Struct({ waitId: Schema.String, pid: Schema.Number }),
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
  readonly started_at: number;
  readonly ended_at: number | null;
  readonly ending: string | null;
  readonly exit_code: number | null;
}

export const waitById = (sql: SqlClient.SqlClient, waitId: string) =>
  sql<WaitRow>`SELECT * FROM waits WHERE wait_id = ${waitId}`.pipe(Effect.map((rows) => rows[0]));

/**
 * Whether the Thread has a wait pending (#714): its command still runs, or its return Message has
 * not yet reached the Thread. A pending wait holds the Thread's Reply, as an open outgoing Request
 * does, so the Reply waits for the turn that reads how the wait ended.
 */
export const hasPendingWait = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<boolean, SqlError> =>
  sql`
    SELECT 1 FROM waits WHERE thread_id = ${threadId} AND ended_at IS NULL
    UNION ALL
    SELECT 1 FROM messages
    WHERE thread_id = ${threadId} AND sender LIKE ${`${WAIT_SENDER_PREFIX}%`}
      AND status IN ('pending', 'held', 'delivering')
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

export const commandOf = (row: WaitRow): ReadonlyArray<string> =>
  JSON.parse(row.command_json) as ReadonlyArray<string>;

/** A wait's return Message comes from its own sender, which no Thread or person has. */
const WAIT_SENDER_PREFIX = "wait:";

export const waitSenderOf = (waitId: string): string => `${WAIT_SENDER_PREFIX}${waitId}`;

/** Whether a Message's sender is a wait: regent wrote it, as it writes a continuation. */
export const isWaitSender = (sender: string): boolean => sender.startsWith(WAIT_SENDER_PREFIX);

/** An argument as a shell would read it back: bare when it is safe, else single-quoted. */
const shellWord = (word: string) =>
  /^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** The command as one line, for a person or an agent to read. */
const commandLine = (argv: ReadonlyArray<string>): string => argv.map(shellWord).join(" ");

/** `45s`, `4m 12s`, or `1h 3m`. */
const durationText = (ms: number): string => {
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
        : `was lost after ${ran}. ${end.ending.detail.replace(/\.$/u, "")}`;
  const tail =
    end.tail.trim() === "" ? "It wrote no output." : `The end of its output:\n${end.tail}`;
  return [
    `[regent: Your wait ${end.waitId} ended. \`${commandLine(end.command)}\` ${how}.]`,
    tail,
    `Its full output is in ${end.logPath}.`,
  ].join("\n\n");
};
