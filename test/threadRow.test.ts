/**
 * What text and a guard are told about a Thread, given its project, its name and its two time
 * columns (#612): the three label forms, and the four predicates of the Thread row module.
 */
import { describe, expect, it } from "@effect/vitest";
import { isArchived, isInPlay, isLive, isSettled } from "../src/threads/row.ts";
import { nameSeenFrom, qualifiedName, threadLabel } from "../src/threads/vocabulary.ts";

describe("the label", () => {
  const cases = [
    {
      thread: { project: "regent", name: "lead" },
      qualified: "regent/lead",
      fromSame: "lead",
      fromOther: "regent/lead",
      note: 'Thread "lead" in project "regent"',
    },
    {
      thread: { project: "~", name: "scratch" },
      qualified: "~/scratch",
      fromSame: "scratch",
      fromOther: "~/scratch",
      note: 'Thread "scratch" (no project)',
    },
  ];

  it.each(cases)(
    "names $thread.project/$thread.name",
    ({ thread, qualified, fromSame, fromOther, note }) => {
      expect(qualifiedName(thread)).toBe(qualified);
      expect(nameSeenFrom(thread, thread.project)).toBe(fromSame);
      expect(nameSeenFrom(thread, "elsewhere")).toBe(fromOther);
      expect(threadLabel(thread)).toBe(note);
    },
  );
});

describe("the predicates", () => {
  const cases = [
    {
      row: "a missing row",
      thread: undefined,
      live: false,
      archived: false,
      settled: false,
      inPlay: false,
    },
    {
      row: "an in-play row",
      thread: { archived_at: null, settled_at: null },
      live: true,
      archived: false,
      settled: false,
      inPlay: true,
    },
    {
      row: "a settled row",
      thread: { archived_at: null, settled_at: 1 },
      live: true,
      archived: false,
      settled: true,
      inPlay: false,
    },
    {
      row: "an archived row",
      thread: { archived_at: 2, settled_at: null },
      live: false,
      archived: true,
      settled: false,
      inPlay: false,
    },
    {
      row: "an archived row that still has a settled time",
      thread: { archived_at: 2, settled_at: 1 },
      live: false,
      archived: true,
      settled: false,
      inPlay: false,
    },
  ];

  it.each(cases)("answers for $row", ({ thread, live, archived, settled, inPlay }) => {
    expect({
      live: isLive(thread),
      archived: isArchived(thread),
      settled: isSettled(thread),
      inPlay: isInPlay(thread),
    }).toEqual({ live, archived, settled, inPlay });
  });
});
