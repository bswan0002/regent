/**
 * Picks turns out of `regent show`'s `recentTurns` by id and origin, not by place: a harness can
 * start a turn of its own (`origin: harness`) at any point, such as pi's background shell
 * completion when an interrupted `sleep` ends (#572, #585).
 */
import type { TurnView } from "../src/threads/operations.ts";

type Turn = Pick<TurnView, "id" | "origin">;

/**
 * The first turn started after the turn `mark` names (from the first turn, when `mark` is
 * undefined or no longer listed) that the harness did not start by itself; undefined until one
 * starts. `turns` is newest first, as `show` lists them.
 */
export const turnAfter = <T extends Turn>(
  turns: ReadonlyArray<T>,
  mark: string | undefined,
): T | undefined => {
  const at = turns.findIndex((turn) => turn.id === mark);
  return turns
    .slice(0, at === -1 ? turns.length : at)
    .findLast((turn) => turn.origin !== "harness");
};
