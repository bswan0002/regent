/**
 * What the user has seen of their Inbox (#869), over the socket: seeing an attention item clears
 * its newness, never the item, for every client and across a Daemon restart.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { AttentionSee } from "../src/attention/operations.ts";
import { createdThread, field } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";
import { makeWorld } from "./world.ts";

const PROJECTS = { alpha: `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n` };

/** A world where `ours` has a turn running, so it can ask questions and send Messages. */
const asking = Effect.fn("asking")(function* (
  dirs: { readonly root?: string; readonly stateDir?: string } = {},
) {
  const world = yield* makeWorld({ projects: PROJECTS, ...dirs });
  const thread = createdThread(
    yield* world.dispatch("thread.create", { project: "alpha", name: "ours" }),
  );
  const process = yield* world.wake(world.pi, thread.id);
  const link = yield* world.linkOf(process);
  yield* process.startTurn;
  const ask = (question: string) =>
    link.ask({ question }).pipe(Effect.map((sent) => field(sent.text, "question_id")!));
  const see = (...itemIds: ReadonlyArray<string>) =>
    world.client.dispatch(AttentionSee, { itemIds });
  return { world, thread, process, link, ask, see };
});

describe("Seeing an attention item", () => {
  it.effect("clears the newness of that item alone, and leaves every one open", () =>
    Effect.gen(function* () {
      const { world, ask, see } = yield* asking();
      const first = yield* ask("Coffee or tea?");
      yield* ask("Which station?");
      yield* world.drain();
      const [one, two] = yield* world.regent.attention();
      expect(one).toMatchObject({ seenAt: null, resolvedAt: null });

      expect(yield* see(one!.id)).toEqual({ seen: [one!.id] });
      const seen = yield* world.regent.attention();
      expect(seen).toEqual([{ ...one, seenAt: expect.any(String) }, two]);
      // Another client's later look changes nothing.
      expect(yield* see(one!.id, "no such item")).toEqual({ seen: [] });
      expect(yield* world.regent.attention()).toEqual(seen);

      // Seen is not answered: the question still takes its answer.
      yield* world.verbs.human.answer({ questionId: first, answer: "Tea." });
      yield* world.drain();
      expect((yield* world.regent.attention()).map((item) => item.id)).toEqual([two!.id]);
      expect(yield* see(one!.id)).toEqual({ seen: [] });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a Message to its own receipt", () =>
    Effect.gen(function* () {
      const { world, link, see } = yield* asking();
      yield* link.send({ to: "human", body: "Done." });
      yield* world.drain();
      const [item] = yield* world.regent.attention();
      expect(yield* see(item!.id)).toEqual({ seen: [] });
      expect(yield* world.regent.attention()).toEqual([item]);
      expect(yield* world.query("human.inbox", {})).toMatchObject({
        messages: [{ body: "Done.", readAt: null }],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("outlasts the Daemon", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
      const before = yield* Effect.gen(function* () {
        const { world, ask, see } = yield* asking(dirs);
        yield* ask("Coffee or tea?");
        yield* world.drain();
        const [item] = yield* world.regent.attention();
        yield* see(item!.id);
        return yield* world.regent.attention();
      }).pipe(Scope.provide(scope));
      yield* Scope.close(scope, Exit.void);

      const next = yield* makeWorld({ projects: PROJECTS, ...dirs });
      expect(yield* next.regent.attention()).toEqual(before);
    }).pipe(Effect.scoped),
  );
});
