/**
 * The agent attach rule's second half (#160): an agent attaches only while it is attached itself,
 * so a pane opens only where the human is already looking. Shared by the attach, and by
 * `thread.create` (#593), which checks it before creating a Thread its creator would attach.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { CommandRejected } from "../engine/Module.ts";
import type { Named } from "../threads/tree.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import * as Phase from "./phase.ts";

/**
 * The Rex block `agent`'s own TUI runs in, or a refusal of its attach of `what` (a Thread's
 * `project:name`, or a description), ending with `consequence` when there is one.
 */
export const attachedAgentBlock = Effect.fn("agentAttach.attachedAgentBlock")(function* (
  sql: SqlClient.SqlClient,
  agent: Named,
  what: string,
  consequence?: string,
): Effect.fn.Return<string | null, CommandRejected | SqlError> {
  const own = yield* Phase.make(sql).snapshot(agent.thread_id);
  if (own !== undefined && Phase.tuiStarted(own)) return own.attachRow.block;
  const state = own === undefined ? "is headless" : "is not attached yet";
  return yield* new CommandRejected({
    reason: `${qualifiedName(agent)} ${state}, so it cannot attach ${what}: an agent may attach a Thread only while it is attached itself, so a pane opens only where the human is already looking.${consequence === undefined ? "" : ` ${consequence}`}`,
  });
});
