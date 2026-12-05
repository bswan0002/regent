/**
 * An agent's `regent rename` and `regent archive` (#272), at the daemon socket: like stop and
 * detach, they reach only the agent's own descendants.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { setupFamily } from "./attachFixture.ts";
import { rejected } from "./harness.ts";

describe("an agent's regent rename and archive", () => {
  it.effect("reach its descendants, and are refused for its parent, a stranger, and itself", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        parent,
        child,
        asParent,
        asChild,
        world: { dispatch, regent },
      } = yield* setupFamily();
      const { thread: stranger } = yield* idleThread;
      for (const [from, target] of [
        [asChild, parent],
        [asParent, stranger],
        [asParent, parent],
      ] as const) {
        const rename = yield* rejected(
          dispatch("thread.rename", { name: "renamed", from }, target.id),
        );
        expect(rename.error.message).toMatch(
          /is not a descendant of .*, so .* cannot rename it: an agent may rename only its own children/,
        );
        const archive = yield* rejected(dispatch("thread.archive", { from }, target.id));
        expect(archive.error.message).toMatch(
          /is not a descendant of .*, so .* cannot archive it: an agent may archive only its own children/,
        );
      }
      expect((yield* regent.show(parent.id)).archivedAt).toBeNull();
      expect((yield* regent.show(stranger.id)).archivedAt).toBeNull();

      expect(
        yield* dispatch("thread.rename", { name: "reviewer", from: asParent }, child.id),
      ).toMatchObject({ id: child.id, name: "reviewer", previousName: child.name });
      expect(yield* dispatch("thread.archive", { from: asParent }, child.id)).toMatchObject({
        outcome: "archived",
        archived: [expect.objectContaining({ id: child.id })],
      });
    }).pipe(Effect.scoped),
  );
});
