/**
 * Hook-started work (#187): a hook's create counts against the parent it names, a Reply to a
 * Request it opened for the user raises nothing, and what it creates records it as the creator,
 * capped at the permission mode of the Thread whose event ran it, or not at all when the user caused
 * the event.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { type PermissionMode } from "../src/threads/vocabulary.ts";
import { ThreadCreate } from "../src/threads/operations.ts";
import { type CreateFixture, piTurn, setupCreate, single } from "./createFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { connect, isRejection } from "./harness.ts";

const OK: HookOutcome = { ok: true };

const reasonOf = (reply: unknown) => (isRejection(reply) ? reply.error.message : undefined);

/** Plays each run through `act`, as a hook's `regent` calls with the run's credential. */
const playAsHook = <E>(
  fixture: CreateFixture,
  act: (
    client: Effect.Success<ReturnType<typeof connect>>,
    run: FakeHookRun,
  ) => Effect.Effect<void, E>,
) =>
  fixture.world.hooks.play((run) =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* connect(fixture.world.socketPath, {
          hook: { credential: run.credential },
        });
        yield* act(client, run);
        return OK;
      }),
    ).pipe(Effect.orDie),
  );

describe("a hook's create limits", () => {
  it.effect("count against the parent it names, and leave a parentless create unlimited", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({
        project: "max_live_children = 1",
        config: 'max_child_depth = 1\n[hooks.post-create]\nspawn = ["spawn"]',
      });
      const replies: Array<unknown> = [];
      playAsHook(fixture, (client, run) =>
        Effect.gen(function* () {
          if (run.payload.thread?.name !== "lead") return;
          const lead = run.payload.thread.id;
          const createChild = (name: string, parent?: string) =>
            client.tryDispatch(
              ThreadCreate,
              { project: "alpha", task: "Go.", name },
              parent === undefined ? {} : { threadId: parent },
            );
          const first = yield* createChild("first", lead);
          replies.push(first);
          replies.push(yield* createChild("second", lead));
          replies.push(yield* createChild("solo-1"));
          replies.push(yield* createChild("solo-2"));
          const firstId = isRejection(first) ? lead : single(first.result).thread.id;
          replies.push(yield* createChild("deeper", firstId));
        }),
      );
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "lead" });
      yield* fixture.world.drain();
      expect(replies.map(reasonOf)).toEqual([
        undefined,
        expect.stringContaining(
          "max_live_children (1) refuses this create: alpha:lead already has 1 live children (first).",
        ),
        undefined,
        undefined,
        expect.stringContaining(
          "max_child_depth (1) refuses this create: the child would sit 2 levels below a Thread with no parent.",
        ),
      ]);
      expect(yield* fixture.regent.show("first")).toMatchObject({
        parent: expect.any(String),
        creator: "hook:spawn",
      });
    }).pipe(Effect.scoped),
  );
});

describe("the ending of a Request a hook opened for the user", () => {
  it.effect("a Reply raises nothing; a failure or a cancel reaches the user", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({
        config:
          '[hooks.post-create]\nspawn = ["spawn"]\n[hooks.post-request-end]\nended = ["ended"]',
      });
      playAsHook(fixture, (client, run) =>
        Effect.gen(function* () {
          if (run.payload.event !== "post-create") return;
          const name = run.payload.thread?.name;
          if (name === "trigger") {
            for (const each of ["replies", "fails", "stopped"]) {
              yield* client.dispatch(ThreadCreate, {
                project: "alpha",
                task: "Do it.",
                name: each,
              });
            }
          }
        }),
      );
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "trigger" });
      yield* fixture.world.drain();
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toContain("stopped");
      const replies = yield* fixture.regent.show("replies");
      const process = yield* fixture.world.processOf(fixture.world.pi, replies.id);
      expect(process.prompts).toHaveLength(1);
      yield* piTurn(process, "done");
      yield* fixture.world.drain();
      const ended = fixture.world.hooks.runs.filter(
        (run) => run.payload.event === "post-request-end",
      );
      expect(ended).toHaveLength(1);
      expect(ended[0]!.payload).toMatchObject({
        thread: { id: replies.id },
        request: { state: "replied", outcome: "done" },
      });
      const tellsHuman = (items: ReadonlyArray<{ readonly kind: string }>) =>
        items.filter((item) => item.kind === "message-to-human");
      expect(tellsHuman(yield* fixture.world.regent.attention(true))).toEqual([]);

      // A failure still reaches the user: archiving the responder fails its Request.
      const fails = yield* fixture.regent.show("fails");
      yield* fixture.world.regent.archive(fails.id);
      yield* fixture.world.drain();
      const failed = yield* fixture.world.regent.attention(true);
      expect(tellsHuman(failed)).toHaveLength(1);
      expect(tellsHuman(failed)[0]).toMatchObject({
        summary: expect.stringContaining("could not finish your Request"),
      });

      // So does a hook's own cancel: the hook is not the requester.
      const stopped = yield* fixture.regent.show("stopped");
      // Through the stop verb as the hook, whose credential the module puts in its `hello`.
      fixture.world.hooks.play((run) =>
        (run.payload.event === "post-create"
          ? fixture.world.verbs
              .hook(run.credential)
              .stop({ thread: { ref: stopped.id }, reason: "Not needed." })
          : Effect.void
        ).pipe(Effect.scoped, Effect.as(OK), Effect.orDie),
      );
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "stopper" });
      yield* fixture.world.drain();
      const cancelled = yield* fixture.world.regent.attention(true);
      expect(tellsHuman(cancelled)).toHaveLength(2);
      expect(tellsHuman(cancelled)[1]).toMatchObject({
        summary: expect.stringContaining("could not finish your Request"),
      });
      const inbox = yield* fixture.regent.inbox();
      expect(inbox.map((message) => message.body).join("\n")).toContain(
        `Cancelled: the human's hook "spawn" stopped alpha:stopped`,
      );
    }).pipe(Effect.scoped),
  );
});

describe("a hook's creator and permission cap", () => {
  /** Plays `post-create` and `post-attention` hooks that each create the Thread `wants` names. */
  const creating = (
    fixture: CreateFixture,
    wants: (run: FakeHookRun) => { name: string; permissionMode?: PermissionMode } | undefined,
    replies: Array<unknown>,
  ) =>
    playAsHook(fixture, (client, run) =>
      Effect.gen(function* () {
        const want = wants(run);
        if (want === undefined) return;
        const { name, permissionMode } = want;
        replies.push(
          yield* client.tryDispatch(ThreadCreate, {
            project: "alpha",
            name,
            ...(permissionMode === undefined ? {} : { overrides: { permissionMode } }),
          }),
        );
      }),
    );

  it.effect("The user's event leaves a hook uncapped, and a hook it caused stays uncapped", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ config: '[hooks.post-create]\nspawn = ["spawn"]' });
      const replies: Array<unknown> = [];
      creating(
        fixture,
        (run) =>
          run.payload.thread?.name === "start"
            ? { name: "narrow", permissionMode: "plan" }
            : run.payload.thread?.name === "narrow"
              ? { name: "wide", permissionMode: "bypassPermissions" }
              : undefined,
        replies,
      );
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "start" });
      yield* fixture.world.drain();
      expect(replies.map(reasonOf)).toEqual([undefined, undefined]);
      // narrow's own mode is plan, but its post-create hook follows the chain back to the user.
      expect(yield* fixture.regent.show("wide")).toMatchObject({
        permissionMode: "bypassPermissions",
        creator: "hook:spawn",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("an agent's event caps the hook at its Thread's mode, down the chain", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({
        config: '[hooks.post-create]\nspawn = ["spawn"]\n[hooks.post-attention]\ntell = ["tell"]',
      });
      const replies: Array<unknown> = [];
      playAsHook(fixture, (client, run) =>
        Effect.gen(function* () {
          const create = (name: string, permissionMode?: PermissionMode) =>
            client
              .tryDispatch(ThreadCreate, {
                project: "alpha",
                name,
                ...(permissionMode === undefined ? {} : { overrides: { permissionMode } }),
              })
              .pipe(Effect.tap((reply) => Effect.sync(() => replies.push(reply))));
          if (run.payload.event === "post-attention") {
            yield* create("broad", "bypassPermissions");
            // Without an explicit mode, the role's default steps down to the cap.
            yield* create("broad");
          } else if (run.payload.thread?.name === "broad") {
            yield* create("broader", "bypassPermissions");
          }
        }),
      );
      const agent = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "agent",
        overrides: { permissionMode: "manual" },
      })).thread;
      const process = yield* fixture.world.wake(fixture.world.pi, agent.id);
      const link = yield* fixture.world.linkOf(process);
      yield* link.send({ to: "human", body: "Look." });
      yield* fixture.world.drain();
      expect(replies.map(reasonOf)).toEqual([
        `Permission mode bypassPermissions is broader than manual, hook "tell"'s cap, set by the Thread whose event led to it, so it is refused. Ask for manual or a narrower mode, or leave the mode out to step down to manual.`,
        undefined,
        // broad's own post-create hook follows the chain back to the agent.
        expect.stringContaining(
          `Permission mode bypassPermissions is broader than manual, hook "spawn"'s cap`,
        ),
      ]);
      expect(yield* fixture.regent.show("broad")).toMatchObject({
        permissionMode: "manual",
        creator: "hook:tell",
      });
    }).pipe(Effect.scoped),
  );
});
