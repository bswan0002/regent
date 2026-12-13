/** The identity that actually crosses the Driver, ledger, socket and a fresh Chat visit. */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { conversationRows, emptyConversation, receive } from "../src/chat/conversation.ts";
import { hooksOf } from "./createFixture.ts";
import { makeWorld } from "./world.ts";

const text = "The route is clear.";
const open = (world: Effect.Success<ReturnType<typeof makeWorld>>, threadId: string) =>
  world.subscribe("thread.chat", { threadId }).pipe(
    Stream.takeUntil((event) => event.type === "native"),
    Stream.runCollect,
  );

describe("Chat final identity over the socket", () => {
  it.effect("never replays completed Codex commentary ahead of its visibility decision", () =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const comment = "A superseded comment.";
      let state: "ready" | "large" | "rollback" = "ready";
      const world = yield* makeWorld({
        projects: {
          alpha: '[defaults]\nharness = "codex"\nmodel = "gpt-6-luna"\neffort = "low"\n',
        },
        definitions: (entries) =>
          entries.map((d) => ({
            ...d,
            history: () =>
              Effect.succeed(
                state === "rollback"
                  ? {
                      items: [
                        {
                          id: "cut",
                          at,
                          kind: "notice" as const,
                          text: "History before rollback unavailable",
                        },
                      ],
                    }
                  : state === "large"
                    ? {
                        items: [],
                        warning: "Older history unavailable before a large transcript entry",
                      }
                    : {
                        items: [
                          {
                            id: "x",
                            at,
                            kind: "notice" as const,
                            text: "Assistant message unavailable",
                          },
                          { id: "y", at, kind: "assistant" as const, text },
                        ],
                      },
              ),
          })),
      });
      const { thread } = yield* world.verbs.human.create({ where: { project: "alpha" } });
      const proc = yield* world.wake(world.codex, thread.id);
      yield* proc.startTurn;
      yield* proc.activity({ kind: "text", text: comment, nativeId: "x" });
      yield* proc.activity({ kind: "text", text, nativeId: "y" });
      yield* proc.result({ outcome: "completed", finalText: text, finalItemId: "y" });
      yield* proc.handled;
      yield* world.drain();
      for (const next of ["ready", "large", "rollback"] as const) {
        state = next;
        let view = emptyConversation;
        for (const event of yield* open(world, thread.id)) {
          view = receive(view, event);
          expect(conversationRows(view).map((row) => row.text)).not.toContain(comment);
        }
        expect(conversationRows(view).filter((row) => row.text === text)).toHaveLength(
          state === "ready" ? 1 : 0,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "withholds a restricted Codex answer on refresh and on every frame of a new visit",
    () =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        let hidden = false;
        const world = yield* makeWorld({
          projects: {
            alpha: '[defaults]\nharness = "codex"\nmodel = "gpt-6-luna"\neffort = "low"\n',
          },
          definitions: (entries) =>
            entries.map((d) => ({
              ...d,
              history: () =>
                Effect.sync(() => ({
                  items: [
                    hidden
                      ? {
                          id: "item-1",
                          at,
                          kind: "notice" as const,
                          text: "Assistant message unavailable",
                        }
                      : { id: "item-1", at, kind: "assistant" as const, text },
                  ],
                })),
            })),
        });
        const { thread } = yield* world.verbs.human.create({ where: { project: "alpha" } });
        const proc = yield* world.wake(world.codex, thread.id);
        yield* proc.startTurn;
        yield* proc.activity({ kind: "text", text, nativeId: "item-1" });
        yield* proc.result({ outcome: "completed", finalText: text, finalItemId: "item-1" });
        yield* proc.handled;
        yield* world.drain();
        let view = emptyConversation;
        for (const event of yield* open(world, thread.id)) view = receive(view, event);
        const answers = () => conversationRows(view).filter((r) => r.text === text);
        expect(answers()).toHaveLength(1);
        hidden = true;
        const stale = yield* open(world, thread.id);
        for (const event of stale) view = receive(view, event);
        expect(answers()).toHaveLength(0);
        expect(JSON.stringify(view)).not.toContain(text);
        expect(
          conversationRows(view).filter((r) => r.text === "Assistant message unavailable"),
        ).toHaveLength(1);
        view = emptyConversation;
        for (const event of yield* open(world, thread.id)) {
          view = receive(view, event);
          expect(answers()).toHaveLength(0);
        }
        expect(view.recorded?.items.find((r) => r.id.startsWith("turn:"))?.nativeId).toBe("item-1");
        // A replacement session cannot approve display for the old item's id.
        yield* proc.changeSession("other");
        yield* proc.handled;
        yield* world.drain();
        for (const event of yield* open(world, thread.id)) {
          view = receive(view, event);
          expect(answers()).toHaveLength(0);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "attaches the implicit Reply and its receipt to the exact Claude prompt, even across a page",
    () =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const world = yield* makeWorld({
          projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "claude-haiku-5-5"\n' },
          definitions: (entries) =>
            entries.map((d) => ({
              ...d,
              history: () =>
                Effect.succeed({
                  items: [
                    { id: "a:0", at, turnId: "prompt-a", kind: "assistant" as const, text },
                    { id: "b:0", at: at + 1, turnId: "prompt-b", kind: "assistant" as const, text },
                  ],
                }),
            })),
        });
        const { thread, requestId } = yield* world.verbs.human.create({
          where: { project: "alpha" },
          task: "Check.",
        });
        const proc = yield* world.processOf(world.claude, thread.id);
        const hooks = hooksOf(proc);
        yield* hooks.prompt("prompt-a", proc.prompts[0]!);
        const link = yield* world.linkOf(proc);
        // The receipt lands in the first forty outgoing rows, its turn in the next page.
        for (let i = 0; i < 39; i++) yield* link.send({ to: "human", body: "Note " + i });
        yield* hooks.stop("prompt-a", text);
        yield* proc.result({
          outcome: "completed",
          finalText: text,
          promptRefs: [proc.promptRefs[0]!],
        });
        yield* proc.handled;
        yield* world.drain();
        let view = emptyConversation;
        for (const event of yield* open(world, thread.id)) view = receive(view, event);
        expect(view.recorded?.items.every((r) => r.kind === "reply")).toBe(true);
        const reply = view.recorded?.items.find((r) => r.unread === "reply:" + requestId);
        expect(conversationRows(view).filter((r) => r.text === text)).toMatchObject([
          { id: reply!.id, at, turnId: "prompt-a", unread: "reply:" + requestId },
          { kind: "assistant", at: at + 1, turnId: "prompt-b" },
        ]);
        expect(reply?.turnId).toBe("prompt-a");
      }).pipe(Effect.scoped),
  );
});
