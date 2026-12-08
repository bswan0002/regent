/**
 * An agent's `regent rename` and `regent archive` (#272), at the daemon socket: an agent has the
 * user's reach (ADR-0020), so it renames and archives any Thread, and the archive records the
 * agent's Thread as who did it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { eventsBy } from "./eventActors.ts";
import { setupFamily } from "./attachFixture.ts";

const archivedBy = (stateDir: string, threadId: string) =>
  eventsBy(stateDir, threadId, "thread.archived");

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
