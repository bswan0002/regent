/**
 * Where an agent's attach opens a pane (#160): beside the agent's own TUI when it is attached.
 * Any agent may attach any Thread (ADR-0020); a headless agent's attach takes the origin it asks
 * for, as the user's does.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Named } from "../threads/tree.ts";
import * as Phase from "./phase.ts";

/** The Rex block `agent`'s own TUI runs in, or null while it has none. */
export const agentBlock = Effect.fn("agentAttach.agentBlock")(function* (
  sql: SqlClient.SqlClient,
  agent: Pick<Named, "thread_id">,
): Effect.fn.Return<string | null, SqlError> {
  const own = yield* Phase.make(sql).snapshot(agent.thread_id);
  return own !== undefined && Phase.tuiStarted(own) ? own.attachRow.block : null;
});
