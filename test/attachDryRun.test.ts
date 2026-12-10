/**
 * `regent attach --dry-run` (#179), at the daemon socket: the layout request an attach would
 * send and the layout that would get it, with nothing changed. The real attach that follows is
 * the source of truth for "the exact request". The CLI, run in-process, then fills the origin.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { setupAttach } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { AttachDryRun, ThreadAttach } from "../src/attach/operations.ts";
import { connect, rejected, type TestClient } from "./harness.ts";
import { single } from "./createFixture.ts";

describe("an attach's dry run", () => {
  it.effect(
    "gives the request the attach then sends, origin and parent included, and changes nothing",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const {
          fake,
          idleThread,
          attachRunning,
          world: { layout, regent, verbs, dispatch, drain, query },
        } = fixture;
        const { thread: parent } = yield* idleThread;
        const { wrapper, tui } = yield* attachRunning(parent.id);
        const child = single(
          yield* verbs.human.create({
            where: { project: "alpha" },
            task: "Review it.",
            role: "general",
            parent: { ref: parent.id },
          }),
        );
        yield* drain();
        const process = fake.processes.find((p) => p.spec.threadId === child.thread.id)!;
        yield* process.startTurn;
        yield* process.handled;
        yield* drain();
        const before = yield* regent.show(child.thread.id);
        const asAgent = {
          threadId: parent.id,
          token: wrapper.env.REGENT_TOKEN,
          session: tui.args[1]!,
        };

        const dryRun = yield* query("attach.dry-run", {
          threadId: child.thread.id,
          origin: "block:parent-agent",
          from: asAgent,
        });
        expect(dryRun.layout).toEqual({ kind: "default" });
        expect(dryRun.instead).toBeUndefined();

        // Mid-turn, and the dry run neither interrupted it nor recorded an attach or a lease.
        expect(yield* drain()).toBe(0);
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
        yield* layout.opened(2);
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
  it.effect("gives a hook's dry run the request its attach sends, as hook:<name>", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, verbs, hooks, socketPath },
      } = yield* setupAttach({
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
      yield* verbs.human.create({ where: { project: "alpha" }, name: "trigger" });
      yield* layout.opened(1);
      const [dryRun] = asked as ReadonlyArray<typeof AttachDryRun.result.Type>;
      expect(dryRun!.request).toEqual(layout.opens[0]!.request);
      expect(dryRun!.request).toMatchObject({ requestedBy: "hook:opener", focus: false });
    }).pipe(Effect.scoped),
  );
  it.effect("refuses a hook whose run has ended, as its attach would be", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { verbs, hooks, socketPath },
      } = yield* setupAttach({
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
      yield* verbs.human.create({ where: { project: "alpha" }, name: "trigger" });
      const client = yield* Deferred.await(left);
      yield* Deferred.await(ended);
      const refused = yield* rejected(client.query(AttachDryRun, { threadId: thread.id }));
      expect(refused.error.message).toMatch(/hook credential is unknown or its run has ended/);
    }).pipe(Effect.scoped),
  );
});

describe("the layout a dry run names", () => {
  it.effect("is the Thread's own from its role, ahead of the project's from its file", () =>
    Effect.gen(function* () {
      const {
        fake,
        world: { verbs, drain, query },
      } = yield* setupAttach({
        projectKeys: `layout = ["rex-tab"]\n`,
        projectToml: `[roles.floater]\nlayout = ["rex-float", "--minimized"]\n`,
      });
      const born = (role?: string) =>
        Effect.gen(function* () {
          const thread = (yield* verbs.human.create({ where: { project: "alpha" }, role: role }))
            .thread;
          yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
          yield* drain();
          expect(fake.latest.spec.threadId).toBe(thread.id);
          yield* fake.latest.startTurn;
          yield* fake.latest.endTurn("completed", "Done.");
          yield* fake.latest.handled;
          return thread;
        });
      const floater = yield* born("floater");
      const plain = yield* born();

      expect((yield* query("attach.dry-run", { threadId: floater.id })).layout).toEqual({
        kind: "thread",
        argv: ["rex-float", "--minimized"],
        role: "floater",
      });
      expect((yield* query("attach.dry-run", { threadId: plain.id })).layout).toEqual({
        kind: "project",
        argv: ["rex-tab"],
        file: expect.stringMatching(/\/projects\/alpha\.toml$/),
      });
    }).pipe(Effect.scoped),
  );
});

describe("a dry run of a Thread an attach would not open", () => {
  it.effect("says an attached Thread's block would be focused, and still gives the request", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { layout, query },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      const dryRun = yield* query("attach.dry-run", { threadId: thread.id });
      expect(dryRun.instead).toEqual({ outcome: "focused", block: "block:test" });
      expect(dryRun.request).toMatchObject({ requestedBy: "human", focus: true });
      expect(
        (yield* query("attach.dry-run", { threadId: thread.id, focus: false })).instead,
      ).toEqual({ outcome: "attached", block: "block:test" });
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Thread the attach would refuse, with the attach's reason", () =>
    Effect.gen(function* () {
      const {
        world: { regent, verbs, query },
      } = yield* setupAttach();
      const archived = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* regent.archive(archived.id);
      const attach = yield* rejected(verbs.human.attach({ thread: { ref: archived.id } }));
      const dryRun = yield* rejected(query("attach.dry-run", { threadId: archived.id }));
      expect(attach.error.message).toMatch(/is archived and cannot be attached/);
      expect(dryRun.error.message).toBe(attach.error.message);
    }).pipe(Effect.scoped),
  );

  it.effect("gives an agent's dry run of another's Thread the agent's block as origin", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { query },
      } = yield* setupAttach();
      const { thread: agent } = yield* idleThread;
      const { thread: stranger } = yield* idleThread;
      const { wrapper, tui } = yield* attachRunning(agent.id);
      const from = { threadId: agent.id, token: wrapper.env.REGENT_TOKEN, session: tui.args[1]! };
      const dryRun = yield* query("attach.dry-run", { threadId: stranger.id, from });
      expect(dryRun.request).toMatchObject({
        thread: { id: stranger.id },
        origin: { block: "block:test" },
        requestedBy: "agent",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an archived Thread, as the attach would", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { regent, query },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* regent.archive(thread.id);
      const refused = yield* rejected(query("attach.dry-run", { threadId: thread.id }));
      expect(refused.error.message).toMatch(/is archived and cannot be attached/);
    }).pipe(Effect.scoped),
  );
});

describe("regent attach --dry-run", () => {
  it.effect(
    "sends this terminal's Rex block as the origin, or --rex-block, and attaches nothing",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const {
          idleThread,
          world: { layout, regent },
        } = fixture;
        const { thread } = yield* idleThread;
        const { run } = makeCli(fixture.world);
        const shell = { env: { REX_BLOCK: "block:typed-in" } };
        const typed = yield* run(["attach", thread.id, "--dry-run", "--json"], shell);
        expect(typed.stderr).toBe("");
        expect(JSON.parse(typed.stdout)).toMatchObject({
          layout: { kind: "default" },
          request: { origin: { block: "block:typed-in" }, requestedBy: "human", focus: true },
        });

        const named = yield* run(
          ["attach", thread.id, "--dry-run", "--rex-block", "block:focused"],
          shell,
        );
        expect(named.code).toBe(0);
        const [first, second, ...json] = named.stdout.trimEnd().split("\n");
        expect([first, second]).toEqual([
          "Layout: Regent's built-in default, a new Rex tab beside the origin's.",
          "Layout request, on the layout's stdin:",
        ]);
        expect(JSON.parse(json.join("\n")).origin).toEqual({ block: "block:focused" });

        const both = yield* run(["attach", thread.id, "--dry-run", "--here"], shell);
        expect(both.code).not.toBe(0);
        expect(both.stderr).toMatch(/--here opens no layout/);

        // --layout names the layout, and says where it was set (#782).
        const floated = yield* run(["attach", thread.id, "--dry-run", "--layout", "float"], shell);
        expect(floated.stdout.split("\n")[0]).toBe(
          "Layout: float (Regent's built-in floating layer over the origin's window), named by --layout.",
        );
        const unknown = yield* run(["attach", thread.id, "--dry-run", "--layout", "nope"], shell);
        expect(unknown.code).not.toBe(0);
        expect(unknown.stderr).toMatch(/No layout is named "nope". The layouts are tab, float/);
        const typo = yield* run(["create", "--attach", "--layout", "flaot", "Do it."], shell);
        expect(typo.code).not.toBe(0);
        expect(typo.stderr).toMatch(/No layout is named "flaot"/);
        expect(typo.stdout).not.toContain("Created Thread");
        const loose = yield* run(["create", "--layout", "float"], shell);
        expect(loose.code).not.toBe(0);
        expect(loose.stderr).toMatch(/does not set attach = true, so the Thread has no TUI/);
        expect(loose.stdout).not.toContain("Created Thread");

        expect(layout.opens).toHaveLength(0);
        expect((yield* regent.show(thread.id)).attach).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect("create --layout follows the role's attach, without --attach (#833)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({
        projectToml: '[roles.paired]\ndescription = "Pairs."\nattach = true\n',
      });
      const { layout, regent } = fixture.world;
      const { run } = makeCli(fixture.world);
      const shell = { env: { REX_BLOCK: "block:typed-in" } };
      const created = yield* run(
        [
          "create",
          "--project",
          "alpha",
          "--role",
          "paired",
          "--name",
          "floater",
          "--layout",
          "float",
        ],
        shell,
      );
      expect(created.stderr).toBe("");
      expect(created.stdout).toContain("Created Thread alpha:floater");
      yield* layout.opened(1);
      expect(layout.opens[0]!.request.thread.id).toBe((yield* regent.show("alpha:floater")).id);
      expect(layout.opens[0]!.layout).toBe("float");

      const closed = yield* run(
        ["create", "--project", "alpha", "--role", "paired", "--no-attach", "--layout", "float"],
        shell,
      );
      expect(closed.code).not.toBe(0);
      expect(closed.stderr).toMatch(/--layout says where .* --no-attach leaves it closed/);
      expect(closed.stdout).not.toContain("Created Thread");

      const both = yield* run(
        ["create", "--project", "alpha", "--role", "paired", "--here", "--layout", "float"],
        shell,
      );
      expect(both.code).not.toBe(0);
      expect(both.stderr).toMatch(/--here runs the TUI in this terminal, so it opens no layout/);
      expect(both.stdout).not.toContain("Created Thread");
      yield* fixture.world.drain();
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
