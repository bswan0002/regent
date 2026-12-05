/**
 * What text is told about a Thread, given its project and its name (#612): the three label forms.
 * The row's four predicates share their cases with the view's, in `fleetScope.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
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
