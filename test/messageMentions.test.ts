/** What a Message's author selected travels beside its text, and never comes from the text (#900). */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { MessageSend } from "../src/headless/operations.ts";
import { mentionsProblem, storedMentions } from "../src/headless/mentions.ts";
import { rejected } from "./harness.ts";
import { makeWorld } from "./world.ts";

const PROJECT = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n`;
const skill = (start: number, end: number) => ({
  kind: "skill" as const,
  target: "tdd",
  start,
  end,
});

const setup = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: PROJECT },
    drivers: ({ pi }) => ({ pi: pi.driver }),
  });
  const { thread } = yield* world.verbs.human.create({ where: { project: "alpha" } });
  return { ...world, thread };
});

describe("a Message's mentions", () => {
  it("cover text of their own, in order", () => {
    expect(mentionsProblem("@tdd then @tdd", [skill(0, 4), skill(10, 14)])).toBeUndefined();
    expect(mentionsProblem("@tdd then @tdd", [skill(10, 14), skill(0, 4)])).toContain("in order");
    expect(mentionsProblem("@tdd then @tdd", [skill(0, 4), skill(3, 8)])).toContain("overlap");
    expect(mentionsProblem("@tdd", [skill(0, 5)])).toContain("does not cover");
    expect(mentionsProblem("@tda", [skill(0, 4)])).toContain("does not cover");
    expect(mentionsProblem("@tdd", [skill(2, 2)])).toContain("in order");
  });

  it("are none for a Message sent before they were kept", () => {
    expect(storedMentions(null)).toEqual([]);
  });

  it.effect("are refused where they do not fit the text", () =>
    Effect.gen(function* () {
      const { thread, client } = yield* setup;
      const refusal = yield* rejected(
        client.dispatch(
          MessageSend,
          { body: "@tdd", mentions: [skill(0, 9)] },
          { threadId: thread.id },
        ),
      );
      expect(refusal).toMatchObject({
        error: { message: expect.stringContaining("does not cover") },
      });
    }).pipe(Effect.scoped),
  );
});
