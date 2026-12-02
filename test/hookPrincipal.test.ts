/**
 * Hook-started work (#187): a Hook's Delegate counts against the Parent it names, a Reply to a
 * Request it opened for Ben raises nothing, and what it creates records it as the Creator,
 * capped at the Permission mode of the Thread whose event ran it, or not at all when Ben caused
 * the event.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { type PermissionMode } from "../src/threads/vocabulary.ts";
import { ThreadCreate, ThreadDelegate } from "../src/threads/operations.ts";
import { type DelegateFixture, piTurn, setupDelegate, single } from "./delegateFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { connect, isRejection } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";

const OK: HookOutcome = { ok: true };

const reasonOf = (reply: unknown) => (isRejection(reply) ? reply.error.message : undefined);

/** Plays each run through `act`, as a Hook's `regent` calls with the run's credential. */
const playAsHook = <E>(
  fixture: DelegateFixture,
  act: (
    client: Effect.Success<ReturnType<typeof connect>>,
    run: FakeHookRun,
  ) => Effect.Effect<void, E>,
) =>
  fixture.hooks.play((run) =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* connect(fixture.socketPath, {
          hook: { credential: run.credential },
        });
        yield* act(client, run);
        return OK;
      }),
    ).pipe(Effect.orDie),
  );

describe("a Hook's Delegate limits", () => {
  it.effect("count against the Parent it names, and leave a parentless Delegate unlimited", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        project: "max_live_children = 1",
        config: 'max_delegate_depth = 1\n[hooks.post-create]\nspawn = ["spawn"]',
      });
      const replies: Array<unknown> = [];
      playAsHook(fixture, (client, run) =>
        Effect.gen(function* () {
          if (run.payload.thread?.name !== "lead") return;
          const lead = run.payload.thread.id;
          const delegate = (name: string, parent?: string) =>
            client.tryDispatch(
              ThreadDelegate,
              { project: "alpha", task: "Go.", name },
              parent === undefined ? {} : { threadId: parent },
            );
          const first = yield* delegate("first", lead);
          replies.push(first);
          replies.push(yield* delegate("second", lead));
          replies.push(yield* delegate("solo-1"));
          replies.push(yield* delegate("solo-2"));
          const firstId = isRejection(first) ? lead : single(first.result).thread.id;
          replies.push(yield* delegate("deeper", firstId));
        }),
      );
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "lead" });
      yield* waitFor(() => replies.length === 5);
      expect(replies.map(reasonOf)).toEqual([
        undefined,
        expect.stringContaining(
          "max_live_children (1) refuses this Delegate: alpha/lead already has 1 live Children (first).",
        ),
        undefined,
        undefined,
        expect.stringContaining(
          "max_delegate_depth (1) refuses this Delegate: the Child would sit 2 levels below a Thread with no Parent.",
        ),
      ]);
      expect(yield* fixture.regent.show("first")).toMatchObject({
        parent: expect.any(String),
        creator: "hook:spawn",
      });
    }).pipe(Effect.scoped),
  );
});

describe("the ending of a Request a Hook opened for Ben", () => {
  it.effect("a Reply raises nothing; a failure or a cancel reaches Ben", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config:
          '[hooks.post-create]\nspawn = ["spawn"]\n[hooks.post-request-end]\nended = ["ended"]',
      });
      playAsHook(fixture, (client, run) =>
        Effect.gen(function* () {
          if (run.payload.event !== "post-create") return;
          const name = run.payload.thread?.name;
          if (name === "trigger") {
            for (const each of ["replies", "fails", "stopped"]) {
              yield* client.dispatch(ThreadDelegate, {
                project: "alpha",
                task: "Do it.",
                name: each,
              });
            }
          }
        }),
      );
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "trigger" });
      const replies = yield* eventually(fixture.regent.list(), (threads) =>
        threads.some((thread) => thread.name === "stopped"),
      ).pipe(Effect.andThen(fixture.regent.show("replies")));
      const process = yield* fixture.processOf(fixture.pi, replies.id);
      yield* waitFor(() => process.prompts.length === 1);
      yield* piTurn(process, "done");
      const ended = yield* eventually(
        Effect.sync(() =>
          fixture.hooks.runs.filter((run) => run.payload.event === "post-request-end"),
        ),
        (runs) => runs.length === 1,
      );
      expect(ended[0]!.payload).toMatchObject({
        thread: { id: replies.id },
        request: { state: "replied", outcome: "done" },
      });
      yield* settle;
      const tellsBen = (items: ReadonlyArray<{ readonly kind: string }>) =>
        items.filter((item) => item.kind === "message-to-ben");
      expect(tellsBen(yield* fixture.regent.attention())).toEqual([]);

      // A failure still reaches Ben: archiving the responder fails its Request.
      const fails = yield* fixture.regent.show("fails");
      yield* fixture.regent.archive(fails.id);
      const failed = yield* eventually(
        fixture.regent.attention(),
        (items) => tellsBen(items).length === 1,
      );
      expect(tellsBen(failed)[0]).toMatchObject({
        summary: expect.stringContaining("could not finish your Request"),
      });

      // So does a Hook's own cancel: the Hook is not the requester.
      const stopped = yield* fixture.regent.show("stopped");
      // Through the stop verb as the Hook, whose credential the module puts in its `hello`.
      fixture.hooks.play((run) =>
        (run.payload.event === "post-create"
          ? fixture.verbs
              .hook(run.credential)
              .stop({ thread: { ref: stopped.id }, reason: "Not needed." })
          : Effect.void
        ).pipe(Effect.scoped, Effect.as(OK), Effect.orDie),
      );
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "stopper" });
      const cancelled = yield* eventually(
        fixture.regent.attention(),
        (items) => tellsBen(items).length === 2,
      );
      expect(tellsBen(cancelled)[1]).toMatchObject({
        summary: expect.stringContaining("could not finish your Request"),
      });
      const inbox = yield* fixture.regent.inbox();
      expect(inbox.map((message) => message.body).join("\n")).toContain(
        `Cancelled: the human's Hook "spawn" stopped alpha/stopped`,
      );
    }).pipe(Effect.scoped),
  );
});

describe("a Hook's Creator and Permission cap", () => {
  /** Plays `post-create` and `post-attention` Hooks that each create the Thread `wants` names. */
  const creating = (
    fixture: DelegateFixture,
    wants: (run: FakeHookRun) => { name: string; permissionMode?: PermissionMode } | undefined,
    replies: Array<unknown>,
  ) =>
    playAsHook(fixture, (client, run) =>
      Effect.gen(function* () {
        const want = wants(run);
        if (want === undefined) return;
        replies.push(yield* client.tryDispatch(ThreadCreate, { project: "alpha", ...want }));
      }),
    );

  it.effect("Ben's event leaves a Hook uncapped, and a Hook it caused stays uncapped", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: '[hooks.post-create]\nspawn = ["spawn"]' });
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
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "start" });
      yield* waitFor(() => replies.length === 2);
      expect(replies.map(reasonOf)).toEqual([undefined, undefined]);
      // narrow's own mode is plan, but its post-create Hook follows the chain back to Ben.
      expect(yield* fixture.regent.show("wide")).toMatchObject({
        permissionMode: "bypassPermissions",
        creator: "hook:spawn",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("an agent's event caps the Hook at its Thread's mode, down the chain", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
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
                ...(permissionMode === undefined ? {} : { permissionMode }),
              })
              .pipe(Effect.tap((reply) => Effect.sync(() => replies.push(reply))));
          if (run.payload.event === "post-attention") {
            yield* create("broad", "bypassPermissions");
            // Without an explicit mode, the Role's default steps down to the cap.
            yield* create("broad");
          } else if (run.payload.thread?.name === "broad") {
            yield* create("broader", "bypassPermissions");
          }
        }),
      );
      const agent = (yield* fixture.verbs.ben.create({
        where: { project: "alpha" },
        name: "agent",
        permissionMode: "manual",
      })).thread;
      const process = yield* fixture.wake(fixture.pi, agent.id);
      const link = yield* fixture.linkOf(process);
      yield* link.send({ to: "human", body: "Look." });
      yield* waitFor(() => replies.length === 3);
      expect(replies.map(reasonOf)).toEqual([
        `Permission mode bypassPermissions is broader than manual, Hook "tell"'s cap, set by the Thread whose event led to it, so it is refused. Ask for manual or a narrower mode, or leave the mode out to step down to manual.`,
        undefined,
        // broad's own post-create Hook follows the chain back to the agent.
        expect.stringContaining(
          `Permission mode bypassPermissions is broader than manual, Hook "spawn"'s cap`,
        ),
      ]);
      expect(yield* fixture.regent.show("broad")).toMatchObject({
        permissionMode: "manual",
        creator: "hook:tell",
      });
    }).pipe(Effect.scoped),
  );
});
