/**
 * An agent's `regent rename` and `regent archive` (#272), at the daemon socket: an agent has the
 * user's reach (ADR-0020), so it renames and archives any Thread, and the archive records the
 * agent's Thread as who did it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads the archive's event from the state database.
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { statePaths } from "../src/paths.ts";
import { setupFamily } from "./attachFixture.ts";

/** Who each `thread.archived` of `threadId` names, oldest first. */
const archivedBy = (stateDir: string, threadId: string) =>
  Effect.sync(() => {
    const reader = new NodeSqlite.DatabaseSync(statePaths(stateDir).database, { readOnly: true });
    try {
      return reader
        .prepare(
          "SELECT payload_json FROM events WHERE thread_id = ? AND event_type = 'thread.archived' ORDER BY sequence",
        )
        .all(threadId)
        .map((row) => (JSON.parse(String(row.payload_json)) as { by?: string }).by);
    } finally {
      reader.close();
    }
  });

describe("an agent's regent rename and archive", () => {
  it.effect("reach its parent and a stranger, and the archive names the agent", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        parent,
        child,
        asParent,
        asChild,
        world: { dispatch, regent, stateDir },
      } = yield* setupFamily();
      const { thread: stranger } = yield* idleThread;

      expect(
        yield* dispatch("thread.rename", { name: "boss", from: asChild }, parent.id),
      ).toMatchObject({ id: parent.id, name: "boss", previousName: parent.name });
      expect(
        yield* dispatch("thread.rename", { name: "other", from: asChild }, stranger.id),
      ).toMatchObject({ id: stranger.id, name: "other" });

      // Neither the child's descendant nor created by it.
      expect(yield* dispatch("thread.archive", { from: asChild }, stranger.id)).toMatchObject({
        outcome: "archived",
        archived: [expect.objectContaining({ id: stranger.id })],
      });
      expect((yield* regent.show(stranger.id)).archivedAt).not.toBeNull();
      expect(yield* archivedBy(stateDir, stranger.id)).toEqual([child.id]);

      expect(yield* dispatch("thread.archive", { from: asParent }, child.id)).toMatchObject({
        outcome: "archived",
      });
      expect(yield* archivedBy(stateDir, child.id)).toEqual([parent.id]);
    }).pipe(Effect.scoped),
  );
});
