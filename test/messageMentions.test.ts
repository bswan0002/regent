/** What a Message's author selected travels beside its text, and never comes from the text (#900). */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ThreadChat } from "../src/chat/operations.ts";
import { MessageSend } from "../src/headless/operations.ts";
import {
  deliveredBody,
  type Mention,
  mentionsProblem,
  storedMentions,
} from "../src/headless/mentions.ts";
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

describe("a mentioned path", () => {
  /** Mentions of `targets`, each where its `@target` next stands in `body`. */
  const inBody = (body: string, ...targets: readonly string[]): ReadonlyArray<Mention> => {
    let from = 0;
    return targets.map((target) => {
      const start = body.indexOf(`@${target}`, from);
      from = start + target.length + 1;
      return { kind: target.endsWith("/") ? "directory" : "file", target, start, end: from };
    });
  };

  it("reads as a path, and leaves every other @ as it was written", () => {
    const body = "修 @my docs/read me.md, not @src/a.ts; see @src/a.ts and @src/ with @tdd";
    const [spaced, , ...rest] = inBody(body, "my docs/read me.md", "src/a.ts", "src/a.ts", "src/");
    const tdd = body.indexOf("@tdd");
    expect(deliveredBody(body, [spaced!, ...rest, skill(tdd, tdd + 4)])).toBe(
      "修 `my docs/read me.md`, not @src/a.ts; see `src/a.ts` and `src/` with @tdd",
    );
    expect(deliveredBody("@a`b", inBody("@a`b", "a`b"))).toBe("`` a`b ``");
    // A body cut short for display no longer holds the mention.
    expect(deliveredBody("see @src/a", [{ ...rest[0]!, start: 4, end: 13 }])).toBe("see @src/a");
    expect(deliveredBody("@src/a.ts", [])).toBe("@src/a.ts");
  });

  it.effect("reaches the harness as text, woken, steered and queued, and stays as authored", () =>
    Effect.gen(function* () {
      const { thread, client, pi, drain, subscribe } = yield* setup;
      const send = (body: string, targets: readonly string[], deliveryMode?: "steer") =>
        client.dispatch(
          MessageSend,
          {
            body,
            mentions: inBody(body, ...targets),
            ...(deliveryMode ? { deliveryMode } : {}),
          },
          { threadId: thread.id },
        );
      const first = "Read @README.md, then @docs/";
      yield* send(first, ["README.md", "docs/"]);
      yield* drain();
      expect(pi.latest.prompts).toEqual(["Read `README.md`, then `docs/`"]);
      yield* pi.latest.startTurn;
      yield* pi.latest.handled;
      yield* send("Use @a b.ts", ["a b.ts"], "steer");
      yield* drain();
      expect(pi.latest.steers.map(({ text }) => text)).toEqual(["Use `a b.ts`"]);
      yield* pi.latest.readSteer(pi.latest.steers[0]!.ref);
      yield* send("Last, @c.ts and @d.ts", ["c.ts"]);
      yield* pi.latest.endTurn("completed", "Done.");
      yield* pi.latest.handled;
      yield* drain();
      expect(pi.latest.prompts.at(-1)).toBe("Last, `c.ts` and @d.ts");
      const [recorded] = yield* subscribe(ThreadChat, { threadId: thread.id }).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      const row = recorded!.items.find(({ text }) => text === first);
      expect(row).toMatchObject({ mentions: inBody(first, "README.md", "docs/") });
    }).pipe(Effect.scoped),
  );
});
