/**
 * How an adapter proves which Thread it speaks for (amendment 4 of #1).
 *
 * Each headless launch gets a random token in its env with `REGENT_THREAD`, and the lease records
 * its hash (`launchToken.ts`). The token alone is not enough: a nested `claude` or `pi` started
 * from the agent's shell inherits the env, token included. So an adapter also names its harness
 * session, which a nested harness cannot share: Claude gives every MCP server its session id in
 * `CLAUDE_CODE_SESSION_ID`, a pi extension reads its session file, and Codex names its thread in
 * each MCP call. The Claude hooks prove themselves the same way (`../claude/turns.ts`), and so
 * does the CLI in an agent's shell (`../cli/shellIdentity.ts`).
 *
 * t3code authenticates its MCP calls with a hashed per-session bearer token bound to the thread
 * and provider session (`apps/server/src/mcp/McpSessionRegistry.ts:122-221`, commit 73c1866).
 * Deviation: t3code binds the token to the session when it issues it; regent learns a new
 * Claude session's id only once the process runs, so it checks the session at each call, and
 * accepts the Thread's superseded sessions too, so an MCP server started before a `/clear` keeps
 * working.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { CommandRejected } from "../engine/Module.ts";
import { hashToken } from "../headless/launchToken.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";

export const AgentCredentials = Schema.Struct({
  threadId: Schema.String,
  token: Schema.String,
  /** The harness session the adapter runs in: a Claude session id, a pi session file, or a Codex thread id. */
  session: Schema.String,
});
export type AgentCredentials = typeof AgentCredentials.Type;

export interface AgentThread {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
}

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/** Whether `token` is the one the Thread's lease holder was launched with. */
export const holdsLeaseToken = (sql: SqlClient.SqlClient, threadId: string, token: string) =>
  sql<{ readonly token_hash: string | null }>`
    SELECT token_hash FROM leases WHERE thread_id = ${threadId}
  `.pipe(
    Effect.map((rows) => rows[0]?.token_hash != null && rows[0].token_hash === hashToken(token)),
  );

/** The Thread the credentials prove, or a rejection saying why they do not. */
export const authenticateAgent = Effect.fn("agentIdentity.authenticateAgent")(function* (
  sql: SqlClient.SqlClient,
  credentials: AgentCredentials,
) {
  const thread = (yield* sql<
    AgentThread & {
      readonly session_ref: string | null;
      readonly archived_at: number | null;
    }
  >`
    SELECT thread_id, project, name, harness, session_ref, archived_at
    FROM threads WHERE thread_id = ${credentials.threadId}
  `)[0];
  if (thread === undefined || thread.archived_at !== null) {
    return yield* reject(`Thread ${credentials.threadId} is unknown or archived.`);
  }
  if (!(yield* holdsLeaseToken(sql, credentials.threadId, credentials.token))) {
    return yield* reject(
      "This session's Regent token does not belong to the process that holds the Thread's lease, so it cannot act for the Thread.",
    );
  }
  if (thread.session_ref !== credentials.session) {
    const superseded = yield* sql`
      SELECT 1 FROM superseded_sessions
      WHERE thread_id = ${credentials.threadId} AND session_ref = ${credentials.session}
    `;
    if (superseded.length === 0) {
      return yield* reject(
        `Session ${credentials.session} is not Thread ${thread.project}/${thread.name}'s session. A harness started from inside an agent's shell cannot act for that agent's Thread.`,
      );
    }
  }
  return {
    thread_id: thread.thread_id,
    project: thread.project,
    name: thread.name,
    harness: thread.harness,
  } satisfies AgentThread;
});
