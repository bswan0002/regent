/**
 * `regent attach --dry-run` (#179), at the Daemon socket: the Layout request an Attach would
 * send and the Layout that would get it, with nothing changed. The real Attach that follows is
 * the source of truth for "the exact request". The real CLI then fills the Origin.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { setupAttach } from "./attachFixture.ts";
import { runCli } from "./cliProcess.ts";
import { AttachDryRun, ThreadAttach } from "../src/attach/operations.ts";
import { connect, rejected, type TestClient } from "./harness.ts";
import { settle, waitFor } from "./probe.ts";
import { single } from "./delegateFixture.ts";

describe("an Attach's dry run", () => {
  it.effect(
    "gives the request the Attach then sends, Origin and Parent included, and changes nothing",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const { fake, layout, regent, verbs, idleThread, attachRunning, dispatch } = fixture;
        const { thread: parent } = yield* idleThread;
        const { wrapper, tui } = yield* attachRunning(parent.id);
        const child = single(
          (yield* verbs.ben.delegate({
            where: { project: "alpha" },
            task: "Review it.",
            role: "general",
            parent: { ref: parent.id },
          })).delegated,
        );
        yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === child.thread.id));
        const process = fake.processes.find((p) => p.spec.threadId === child.thread.id)!;
        yield* process.startTurn;
        yield* process.handled;
        const before = yield* regent.show(child.thread.id);
        const asAgent = {
          threadId: parent.id,
          token: wrapper.env.REGENT_TOKEN,
          session: tui.args[1]!,
        };

        const dryRun = yield* regent.query("attach.dry-run", {
          threadId: child.thread.id,
          origin: "block:parent-agent",
          from: asAgent,
        });
        expect(dryRun.layout).toEqual({ kind: "default" });
        expect(dryRun.instead).toBeUndefined();

        // Mid-turn, and the dry run neither interrupted it nor recorded an Attach or a Lease.
        yield* settle;
        expect(process.interrupts).toBe(0);
        expect(process.stopRequested).toBe(false);
        expect(layout.opens).toHaveLength(1);
        expect(yield* regent.show(child.thread.id)).toEqual(before);

        yield* process.endTurn("completed", "Reviewed.");
        yield* process.handled;
        yield* dispatch(
          "thread.attach",
          { origin: "block:parent-agent", from: asAgent },
          child.thread.id,
        );
        yield* waitFor(() => layout.opens.length === 2);
        expect(dryRun.request).toEqual(layout.opens[1]!.request);
        // The agent's own block, whatever it named (#160).
        expect(dryRun.request).toMatchObject({
          origin: { block: "block:test" },
          parent: { id: parent.id, block: "block:test" },
          requestedBy: "agent",
          focus: false,
        });
      }).pipe(Effect.scoped),
  );
  it.effect("gives a Hook's dry run the request its Attach sends, as hook:<name>", () =>
    Effect.gen(function* () {
      const { layout, verbs, idleThread, hooks, socketPath } = yield* setupAttach({
        config: '[hooks.post-create]\nopener = ["opener"]',
      });
      const { thread } = yield* idleThread;
      const asked: Array<unknown> = [];
      hooks.play((run) =>
        run.payload.thread?.name !== "trigger"
          ? Effect.succeed({ ok: true })
          : Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(socketPath, {
                  hook: { credential: run.credential },
                });
                asked.push(
                  yield* client.query(AttachDryRun, {
                    threadId: thread.id,
                    origin: "block:hook",
                  }),
                );
                yield* client.dispatch(
                  ThreadAttach,
                  { origin: "block:hook" },
                  { threadId: thread.id },
                );
                return { ok: true } as const;
              }),
            ).pipe(Effect.orDie),
      );
      yield* verbs.ben.create({ where: { project: "alpha" }, name: "trigger" });
      yield* waitFor(() => layout.opens.length === 1);
      const [dryRun] = asked as ReadonlyArray<typeof AttachDryRun.result.Type>;
      expect(dryRun!.request).toEqual(layout.opens[0]!.request);
      expect(dryRun!.request).toMatchObject({ requestedBy: "hook:opener", focus: false });
    }).pipe(Effect.scoped),
  );
  it.effect("refuses a Hook whose run has ended, as its Attach would be", () =>
    Effect.gen(function* () {
      const { verbs, idleThread, hooks, socketPath } = yield* setupAttach({
        config: '[hooks.post-create]\nopener = ["opener"]',
      });
      const { thread } = yield* idleThread;
      const scope = yield* Effect.scope;
      const ended = yield* Deferred.make<void>();
      const left = yield* Deferred.make<TestClient>();
      hooks.play((run) =>
        run.payload.thread?.name !== "trigger"
          ? Effect.succeed({ ok: true })
          : connect(socketPath, { hook: { credential: run.credential } }).pipe(
              Scope.provide(scope),
              Effect.flatMap((client) => Deferred.succeed(left, client)),
              Effect.as({ ok: true } as const),
              Effect.orDie,
              Effect.ensuring(Deferred.succeed(ended, undefined)),
            ),
      );
      yield* verbs.ben.create({ where: { project: "alpha" }, name: "trigger" });
      const client = yield* Deferred.await(left);
      yield* Deferred.await(ended);
      const refused = yield* rejected(client.query(AttachDryRun, { threadId: thread.id }));
      expect(refused.error.message).toMatch(/Hook credential is unknown or its run has ended/);
    }).pipe(Effect.scoped),
  );
});

describe("the Layout a dry run names", () => {
  it.effect("is the Thread's own from its Role, ahead of the Project's from its file", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs } = yield* setupAttach({
        projectKeys: `layout = ["rex-tab"]\n`,
        projectToml: `[roles.floater]\nlayout = ["rex-float", "--minimized"]\n`,
      });
      const born = (role?: string) =>
        Effect.gen(function* () {
          const thread = (yield* verbs.ben.create({ where: { project: "alpha" }, role: role }))
            .thread;
          yield* verbs.ben.send({ to: { ref: thread.id }, body: "First task." });
          yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === thread.id));
          yield* fake.latest.startTurn;
          yield* fake.latest.endTurn("completed", "Done.");
          yield* fake.latest.handled;
          return thread;
        });
      const floater = yield* born("floater");
      const plain = yield* born();

      expect((yield* regent.query("attach.dry-run", { threadId: floater.id })).layout).toEqual({
        kind: "thread",
        argv: ["rex-float", "--minimized"],
        role: "floater",
      });
      expect((yield* regent.query("attach.dry-run", { threadId: plain.id })).layout).toEqual({
        kind: "project",
        argv: ["rex-tab"],
        file: expect.stringMatching(/\/projects\/alpha\.toml$/),
      });
    }).pipe(Effect.scoped),
  );
});

describe("a dry run of a Thread an Attach would not open", () => {
  it.effect("says an Attached Thread's block would be focused, and still gives the request", () =>
    Effect.gen(function* () {
      const { layout, regent, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      const dryRun = yield* regent.query("attach.dry-run", { threadId: thread.id });
      expect(dryRun.instead).toEqual({ outcome: "focused", block: "block:test" });
      expect(dryRun.request).toMatchObject({ requestedBy: "ben", focus: true });
      expect(
        (yield* regent.query("attach.dry-run", { threadId: thread.id, focus: false })).instead,
      ).toEqual({ outcome: "attached", block: "block:test" });
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Thread the Attach would refuse, with the Attach's reason", () =>
    Effect.gen(function* () {
      const { regent, verbs } = yield* setupAttach();
      const archived = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* regent.archive(archived.id);
      const attach = yield* rejected(verbs.ben.attach({ thread: { ref: archived.id } }));
      const dryRun = yield* rejected(regent.query("attach.dry-run", { threadId: archived.id }));
      expect(attach.error.message).toMatch(/is archived and cannot be Attached/);
      expect(dryRun.error.message).toBe(attach.error.message);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "applies the agent Attach rule: an agent's dry run of another's Thread is refused",
    () =>
      Effect.gen(function* () {
        const { regent, idleThread, attachRunning, dispatch } = yield* setupAttach();
        const { thread: agent } = yield* idleThread;
        const { thread: stranger } = yield* idleThread;
        const { wrapper, tui } = yield* attachRunning(agent.id);
        const from = { threadId: agent.id, token: wrapper.env.REGENT_TOKEN, session: tui.args[1]! };
        const attach = yield* rejected(dispatch("thread.attach", { from }, stranger.id));
        const dryRun = yield* rejected(
          regent.query("attach.dry-run", { threadId: stranger.id, from }),
        );
        expect(attach.error.message).toMatch(/is not a descendant of/);
        expect(dryRun.error.message).toBe(attach.error.message);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses an archived Thread, as the Attach would", () =>
    Effect.gen(function* () {
      const { regent, idleThread } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* regent.archive(thread.id);
      const refused = yield* rejected(regent.query("attach.dry-run", { threadId: thread.id }));
      expect(refused.error.message).toMatch(/is archived and cannot be Attached/);
    }).pipe(Effect.scoped),
  );
});

describe("regent attach --dry-run", () => {
  it.effect(
    "sends this terminal's Rex block as the Origin, or --rex-block, and Attaches nothing",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const { layout, regent, idleThread } = fixture;
        const { thread } = yield* idleThread;
        const env = {
          REGENT_STATE_DIR: fixture.dirs.stateDir,
          REGENT_CONFIG_DIR: fixture.configDir,
          REX_BLOCK: "block:typed-in",
        };
        const typed = yield* Effect.promise(() =>
          runCli(["attach", thread.id, "--dry-run", "--json"], env),
        );
        expect(typed.stderr).toBe("");
        expect(JSON.parse(typed.stdout)).toMatchObject({
          layout: { kind: "default" },
          request: { origin: { block: "block:typed-in" }, requestedBy: "ben", focus: true },
        });

        const named = yield* Effect.promise(() =>
          runCli(["attach", thread.id, "--dry-run", "--rex-block", "block:focused"], env),
        );
        expect(named.code).toBe(0);
        const [first, second, ...json] = named.stdout.trimEnd().split("\n");
        expect([first, second]).toEqual([
          "Layout: regent's built-in default, a new Rex tab beside the Origin's.",
          "Layout request, on the Layout's stdin:",
        ]);
        expect(JSON.parse(json.join("\n")).origin).toEqual({ block: "block:focused" });

        const both = yield* Effect.promise(() =>
          runCli(["attach", thread.id, "--dry-run", "--here"], env),
        );
        expect(both.code).not.toBe(0);
        expect(both.stderr).toMatch(/--here opens no Layout/);

        expect(layout.opens).toHaveLength(0);
        expect((yield* regent.show(thread.id)).attach).toBeNull();
      }).pipe(Effect.scoped),
  );
});
