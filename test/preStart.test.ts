/**
 * The blocking `pre-start` hook (#178, ADR-0015), driven over the daemon socket. The fake hook
 * runner plays each hook, calling the daemon with the run's credential as a real hook's `regent`
 * would; the fake layout and `attach --here`'s real client half play the Rex side.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Compares a hook's cwd with the workspace's real path.
import * as NodeFS from "node:fs";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { ThreadAttach } from "../src/attach/operations.ts";
import { ThreadArchive } from "../src/threads/operations.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { setupAttach } from "./attachFixture.ts";
import { startChannel } from "./claudeSession.ts";
import { setupDelegate, single } from "./delegateFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { connect } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const OK: HookOutcome = { ok: true };

/** The parts of `regent show --json` the recipe reads. */
interface ShownThread {
  readonly id: string;
  readonly attach: { readonly status: string; readonly block: string | null } | null;
}

/** Runs `call` as the hook of `run`'s `regent` would, with its credential, then succeeds. */
const asHook = <A, E>(
  socketPath: string,
  run: FakeHookRun,
  call: (
    client: Effect.Success<ReturnType<typeof connect>>,
    threadId: string,
  ) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* connect(socketPath, { hook: { credential: run.credential } });
      yield* call(client, run.payload.thread!.id);
      return OK;
    }),
  ).pipe(Effect.orDie);

/** `regent attach <thread>` as the hook of `run` runs it, from `origin`. */
const hookAttach = (socketPath: string, run: FakeHookRun, origin?: string) =>
  asHook(socketPath, run, (client, threadId) =>
    client.dispatch(ThreadAttach, origin === undefined ? {} : { origin }, { threadId }),
  );

/**
 * The guide's open-with-parent recipe: when the parent is attached, attach the new Thread beside
 * it, with the parent's block as the origin.
 */
const openWithParent = (socketPath: string) => (run: FakeHookRun) => {
  const parent = run.payload["parent"] as ShownThread | null;
  const block = parent?.attach?.status === "running" ? parent.attach.block : null;
  return run.payload.event !== "pre-start" || block === null
    ? Effect.succeed(OK)
    : hookAttach(socketPath, run, block);
};

const preStarts = (runs: ReadonlyArray<FakeHookRun>) =>
  runs.filter((run) => run.payload.event === "pre-start");

describe("the pre-start hook", () => {
  it.effect("holds a delegate's first delivery until it exits, then the child starts", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: '[hooks]\npre-start = ["prepare"]' });
      const {
        regent,
        world: { verbs, hooks, drain },
      } = fixture;
      const gate = yield* Deferred.make<void>();
      const holding = yield* Deferred.make<FakeHookRun>();
      hooks.play((run) =>
        run.payload["parent"] === null
          ? Effect.succeed(OK)
          : Deferred.succeed(holding, run).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.as(OK),
            ),
      );
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const process = yield* fixture.world.wake(fixture.world.pi, lead.id);
      const link = yield* fixture.world.linkOf(process);
      yield* link.delegate({ task: "Say done." });
      const child = yield* regent.show("general-1");

      const run = yield* Deferred.await(holding);
      expect(run.payload.event).toBe("pre-start");
      expect(run.timeoutMs).toBe(30_000);
      expect(run.payload).toMatchObject({
        event: "pre-start",
        hook: "pre-start",
        thread: { id: child.id, name: "general-1" },
        parent: { id: lead.id, name: "lead" },
        depth: 0,
      });
      // The hook still runs: everything else the daemon would do is done.
      yield* drain({ held: 1 });
      expect(fixture.world.pi.processes.some((p) => p.spec.threadId === child.id)).toBe(false);

      yield* Deferred.succeed(gate, undefined);
      yield* drain();
      const childProcess = yield* fixture.world.processOf(fixture.world.pi, child.id);
      expect(childProcess.prompts).toHaveLength(1);
      expect(childProcess.prompts[0]).toContain("Say done.");
    }).pipe(Effect.scoped),
  );

  it.effect("runs before the first Message a Thread created without one later gets", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: '[hooks]\npre-start = ["prepare"]' });
      const {
        world: { verbs, hooks, drain },
      } = fixture;
      const gate = yield* Deferred.make<void>();
      hooks.play(() => Deferred.await(gate).pipe(Effect.as(OK)));
      const thread = (yield* verbs.human.create({ where: { project: "alpha" }, name: "later" }))
        .thread;
      expect((yield* hooks.next).payload).toMatchObject({
        event: "pre-start",
        thread: { id: thread.id },
      });
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      // The hook still runs: everything else the daemon would do is done.
      yield* drain({ held: 1 });
      expect(fixture.world.pi.processes).toEqual([]);

      yield* Deferred.succeed(gate, undefined);
      yield* drain();
      const process = yield* fixture.world.processOf(fixture.world.pi, thread.id);
      expect(process.prompts).toHaveLength(1);
      expect(process.prompts[0]).toContain("First task.");
      // Once only: later Messages run no pre-start.
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Second." });
      yield* drain();
      expect(preStarts(hooks.runs)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "cannot veto: a failed or timed-out run raises an attention item and the Thread starts",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          config: '[hooks.pre-start]\nprepare = ["prepare"]',
        });
        const {
          world: {
            verbs,
            hooks,
            drain,
            regent: { attention },
          },
        } = fixture;
        hooks.play(() =>
          Effect.succeed({ ok: false, detail: "killed after 30 s" } satisfies HookOutcome),
        );
        const thread = (yield* verbs.human.create({ where: { project: "alpha" }, name: "starter" }))
          .thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
        yield* drain();
        const process = yield* fixture.world.processOf(fixture.world.pi, thread.id);
        expect(process.prompts).toHaveLength(1);
        const items = yield* attention(true);
        expect(items.find((item) => item.kind === "hook-failed")).toMatchObject({
          thread: "alpha/starter",
          summary: 'Hook "prepare" (pre-start) failed for alpha/starter: killed after 30 s',
          hint: expect.stringMatching(/^The Thread started without it\. Fix the hook in /),
        });
      }).pipe(Effect.scoped),
  );

  it.effect("finishes when it archives its own Thread, and the next one does not run", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks.pre-start]\ndiscard = ["discard"]\nprepare = ["prepare"]',
      });
      const finished = yield* Deferred.make<void>();
      fixture.world.hooks.play((run) =>
        asHook(fixture.world.socketPath, run, (client, threadId) =>
          client
            .dispatch(ThreadArchive, {}, { threadId })
            .pipe(Effect.andThen(Deferred.succeed(finished, undefined))),
        ),
      );
      const thread = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "brief",
      })).thread;
      yield* Deferred.await(finished);
      expect((yield* fixture.regent.show(thread.id)).archivedAt).not.toBeNull();
      yield* fixture.world.drain();
      expect(preStarts(fixture.world.hooks.runs).map((run) => run.payload.hook)).toEqual([
        "discard",
      ]);
      expect(
        (yield* fixture.world.regent.attention(true)).filter((item) =>
          item.kind.startsWith("hook-"),
        ),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs in an isolated child's workspace, once it is made, before the Request", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        git: true,
        config: '[hooks]\npre-start = ["prepare"]',
      });
      const {
        regent,
        world: { verbs, hooks, drain },
      } = fixture;
      const gate = yield* Deferred.make<void>();
      hooks.play(() => Deferred.await(gate).pipe(Effect.as(OK)));
      const started = single(
        (yield* verbs.human.delegate({
          where: { project: "alpha" },
          task: "Fix it.",
          isolation: "isolated",
        })).delegated,
      );
      const settled = yield* regent.settled(started.thread.id);
      const run = yield* hooks.next;
      expect(run.payload).toMatchObject({
        event: "pre-start",
        thread: { id: started.thread.id },
      });
      expect(run.cwd).toBe(NodeFS.realpathSync(settled.path));
      // The hook still runs: everything else the daemon would do is done.
      yield* drain({ held: 1 });
      expect(fixture.world.pi.processes).toEqual([]);
      yield* Deferred.succeed(gate, undefined);
      yield* drain();
      const process = yield* fixture.world.processOf(fixture.world.pi, started.thread.id);
      expect(process.prompts).toHaveLength(1);
      expect(preStarts(hooks.runs)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("birth through the pre-start hook", () => {
  it.effect(
    "a pre-start attach births a Claude Thread in its TUI through its layout, as hook:<name>",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach({
          harness: "claude",
          config: '[hooks.pre-start]\nopen = ["open-it"]',
        });
        const {
          fake,
          world: { regent, verbs, layout, hooks, socketPath, drain },
        } = fixture;
        const attached = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<void>();
        hooks.play((run) =>
          hookAttach(socketPath, run, "block:origin").pipe(
            Effect.andThen(Deferred.succeed(attached, undefined)),
            Effect.andThen(Deferred.await(exit)),
            Effect.as(OK),
          ),
        );
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
        // Its own attach does not cut the hook off: the TUI opens once it exits.
        yield* Deferred.await(attached);
        // The hook still runs: everything else the daemon would do is done.
        yield* drain({ held: 1 });
        expect(layout.opens).toEqual([]);
        yield* Deferred.succeed(exit, undefined);
        yield* layout.opened(1);
        expect(layout.opens[0]!.request).toMatchObject({
          thread: { id: thread.id },
          origin: { block: "block:origin" },
          requestedBy: "hook:open",
          focus: false,
        });

        const wrapper = fixture.wrapperFor(layout.opens[0]!.request);
        const tui = yield* wrapper.ready("block:tui");
        yield* wrapper.started;
        const sessionId = (yield* regent.show(thread.id)).session.current as string;
        expect(tui.args.slice(0, 2)).toEqual(["--session-id", sessionId]);
        // The first Message is the visible TUI's first turn: no headless process ran it.
        const channel = yield* startChannel({ ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId });
        yield* waitOutsideDaemon(
          "the channel server pushes the first Message",
          () => channel.pushes.length === 1,
        );
        expect(channel.pushes[0]!.content).toContain("First task.");
        expect(fake.processes).toEqual([]);
        expect((yield* regent.show(thread.id)).attach).toMatchObject({
          requestedBy: "hook:open",
          block: "block:tui",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("with no attach, a Claude Thread is born headless", () =>
    Effect.gen(function* () {
      const {
        fake,
        world: { verbs, layout, hooks, drain },
      } = yield* setupAttach({
        harness: "claude",
        config: '[hooks]\npre-start = ["look"]',
      });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.spec.threadId).toBe(thread.id);
      expect(fake.latest.prompts[0]).toContain("First task.");
      expect(preStarts(hooks.runs)).toHaveLength(1);
      expect(layout.opens).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "the open-with-parent recipe opens a child beside its attached parent, and leaves it headless otherwise",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach({
          harness: "claude",
          config: '[hooks.pre-start]\nfollow = ["follow-parent"]',
        });
        const {
          fake,
          world: { regent, verbs, layout, hooks, socketPath, drain },
        } = fixture;
        hooks.play(openWithParent(socketPath));

        // The user opens the parent; its own pre-start finds no parent and does nothing.
        const parent = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
          .thread;
        yield* verbs.human.attach({ thread: { ref: parent.id } });
        yield* layout.opened(1);
        const parentWrapper = fixture.wrapperFor(layout.opens[0]!.request);
        yield* parentWrapper.ready("block:lead");
        yield* parentWrapper.started;

        const child = single(
          (yield* verbs.human.delegate({
            where: { project: "alpha" },
            task: "Review it.",
            role: "general",
            parent: { ref: parent.id },
          })).delegated,
        );
        yield* layout.opened(2);
        expect(layout.opens[1]!.request).toMatchObject({
          thread: { id: child.thread.id },
          origin: { block: "block:lead" },
          parent: { id: parent.id, block: "block:lead" },
          requestedBy: "hook:follow",
          focus: false,
        });
        const wrapper = fixture.wrapperFor(layout.opens[1]!.request);
        const tui = yield* wrapper.ready("block:review");
        yield* wrapper.started;
        const sessionId = (yield* regent.show(child.thread.id)).session.current as string;
        expect(tui.args.slice(0, 2)).toEqual(["--session-id", sessionId]);
        const channel = yield* startChannel({ ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId });
        yield* waitOutsideDaemon(
          "the channel server pushes the Request",
          () => channel.pushes.length === 1,
        );
        expect(channel.pushes[0]!.content).toContain("Review it.");

        // With the parent headless, the next child is born headless.
        yield* parentWrapper.exited(0);
        yield* drain();
        expect((yield* regent.show(parent.id)).attach).toBeNull();
        const headless = single(
          (yield* verbs.human.delegate({
            where: { project: "alpha" },
            task: "Check it.",
            role: "general",
            parent: { ref: parent.id },
          })).delegated,
        );
        yield* drain();
        expect(fake.processes.some((process) => process.spec.threadId === headless.thread.id)).toBe(
          true,
        );
        expect(layout.opens).toHaveLength(2);
      }).pipe(Effect.scoped),
  );
});
