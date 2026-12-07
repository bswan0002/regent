/**
 * What text is told about a Thread, given its project and its name (#612): the three label forms.
 * The row's four predicates share their cases with the view's, in `fleetScope.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  nameProblem,
  nameSeenFrom,
  parseAddress,
  qualifiedName,
  threadLabel,
} from "../src/threads/vocabulary.ts";

describe("the label", () => {
  const cases = [
    {
      thread: { project: "regent", name: "lead" },
      qualified: "regent:lead",
      fromSame: "lead",
      fromOther: "regent:lead",
      note: 'Thread "lead" in project "regent"',
    },
    {
      thread: { project: "~", name: "scratch" },
      qualified: ":scratch",
      fromSame: "scratch",
      fromOther: ":scratch",
      note: 'Thread "scratch" (no project)',
    },
  ];

  it.each(cases)(
    "names $thread.project:$thread.name",
    ({ thread, qualified, fromSame, fromOther, note }) => {
      expect(qualifiedName(thread)).toBe(qualified);
      expect(nameSeenFrom(thread, thread.project)).toBe(fromSame);
      expect(nameSeenFrom(thread, "elsewhere")).toBe(fromOther);
      expect(threadLabel(thread)).toBe(note);
    },
  );
});

describe("a Thread name follows git's branch-name rules (#750)", () => {
  it.each([
    "lead",
    "feat/login",
    "CLDYFE-4739-send-inventory-export-id",
    "a".repeat(200),
    "fix/deep/nested.name",
    "@x",
  ])("accepts %s", (name) => {
    expect(nameProblem(name)).toBeUndefined();
  });

  it.each([
    "",
    "a:b",
    "-x",
    "/x",
    "x/",
    "a//b",
    "a..b",
    ".x",
    "a/.b",
    "x.",
    "x.lock",
    "a/b.lock/c",
    "a b",
    "a~b",
    "a^b",
    "a?b",
    "a*b",
    "a[b",
    "a\\b",
    "a@{b",
    "@",
    "HEAD",
    "a\tb",
    "00000000-0000-0000-0000-000000000000",
  ])("rejects %j", (name) => {
    expect(nameProblem(name)).toBeDefined();
  });
});

describe("an address (#750)", () => {
  it.each([
    ["lead", { name: "lead" }],
    ["feat/login", { name: "feat/login" }],
    ["regent:lead", { project: "regent", name: "lead" }],
    ["regent:feat/login", { project: "regent", name: "feat/login" }],
    [":scratch", { project: "~", name: "scratch" }],
  ])("parses %s", (ref, parsed) => {
    expect(parseAddress(ref)).toEqual(parsed);
  });

  it.each(["~/x", "~", "~/feat/x"])("rejects the old form %s, naming the new syntax", (ref) => {
    const parsed = parseAddress(ref);
    expect(parsed).toHaveProperty("problem");
    expect((parsed as { problem: string }).problem).toMatch(/project:name.*:name/);
  });
});
