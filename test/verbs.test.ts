/**
 * The path that sends any operation carrying the sender (#622), and the send, delegate, stop,
 * rename, and archive verbs (#255, #272), run through the verbs module against the in-process
 * daemon as the user, a hook, and a named Thread. The agent tools' and the CLI's wording of them are covered
 * where those callers are tested (`messaging.test.ts`, `delegate.test.ts`, `cliText.test.ts`).
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { AttachDryRun, ThreadDetach } from "../src/attach/operations.ts";
import type { DaemonClient } from "../src/client/DaemonClient.ts";
import * as Verbs from "../src/client/Verbs.ts";
import { MessageSend } from "../src/headless/operations.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { ProjectRename } from "../src/projects/operations.ts";
import { QuestionAsk, ThreadStop } from "../src/requests/operations.ts";
import { ThreadShow } from "../src/threads/operations.ts";
import { setupAttach } from "./attachFixture.ts";
import { type DelegateFixture, piTurn, setupDelegate } from "./delegateFixture.ts";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { makeWorld } from "./world.ts";

const BETA = '[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n';

/** An idle pi Thread with a live process, to speak as. */
const running = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const { thread } = yield* fixture.world.verbs.human.create({
      where: { project: "alpha" },
      name: name,
    });
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    yield* piTurn(process, "Ready.");
    return { thread, process, verbs: fixture.world.verbs.of(process) };
  });

/** The user's verbs on `client`, recording the name of each command and query they send, in order. */
const recordingHuman = (client: DaemonClient) => {
  const dispatched: Array<string> = [];
  const queried: Array<string> = [];
  const recording: DaemonClient = {
    ...client,
    dispatch: (operation, payload, options) =>
      Effect.suspend(() => {
        dispatched.push(operation.name);
        return client.dispatch(operation, payload, options);
      }),
    query: (operation, input) =>
      Effect.suspend(() => {
        queried.push(operation.name);
        return client.query(operation, input);
      }),
  };
  return {
    verbs: Verbs.make({ kind: "human" }, () => Effect.succeed(recording)),
    dispatched,
    queried,
  };
};

/** A speaker's verbs whose every connect dies: a call that fails first never reaches it. */
const unconnected = (speaker: Verbs.Speaker) =>
  Verbs.make(speaker, () => Effect.die("not reached"));

describe("The path", () => {
  it.effect("sends as a named Thread with its credentials, finding a bare name at home", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const { verbs } = yield* running(fixture, "lead");
      const { thread: target } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "peer",
      });
      yield* fixture.world.dispatch("thread.create", { project: "beta", name: "peer" });
      const { thread, result } = yield* verbs.command(
        MessageSend,
        { body: "From lead." },
        { to: { reference: { ref: "peer" } } },
      );
      expect(thread.id).toBe(target.id);
      expect(result.outcome).toBe("woke");
      expect((yield* fixture.regent.show(target.id)).recentMessages[0]).toMatchObject({
        body: "From lead.",
        sender: "alpha:lead",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends as the user with no sender, to a Thread id in hand with no resolve", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { thread: target } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "target",
      });
      const { verbs, queried } = recordingHuman(fixture.world.client);
      const sent = yield* verbs.command(
        MessageSend,
        { body: "From you." },
        { to: { threadId: target.id } },
      );
      expect(sent).toEqual({ result: expect.objectContaining({ outcome: "woke" }) });
      expect(queried).toEqual([]);
      expect((yield* fixture.regent.show(target.id)).recentMessages[0]).toMatchObject({
        body: "From you.",
        sender: "human",
      });
      // A reference, by contrast, is resolved first.
      yield* verbs.command(ThreadStop, {}, { to: { reference: { ref: target.id } } });
      expect(queried).toEqual(["thread.resolve"]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends as a hook with no sender: its credential travels in the connection", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ config: '[hooks.post-create]\nhand = ["hand"]' });
      // A hook's credential lasts only while it runs.
      const done = yield* Deferred.make<HookOutcome>();
      fixture.world.hooks.play(() => Deferred.await(done));
      const run = yield* fixture.world.hooks.next.pipe(Effect.forkScoped);
      const { thread } = yield* fixture.idleThread;
      const asHook = fixture.world.verbs.hook((yield* Fiber.join(run)).credential);
      yield* asHook.command(
        MessageSend,
        { body: "From the hook." },
        { to: { reference: { ref: thread.id } } },
      );
      expect((yield* fixture.world.regent.show(thread.id)).recentMessages[0]).toMatchObject({
        body: "From the hook.",
        sender: "hook:hand",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("fills a query's Thread id from a reference", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, verbs },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const preview = yield* verbs.human.query(
        AttachDryRun,
        { origin: "block:origin" },
        { ref: thread.name, where: { project: "alpha" } },
      );
      expect(preview.thread.id).toBe(thread.id);
      expect(preview.result.request).toMatchObject({ thread: { id: thread.id } });
      expect(layout.opens).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("fails with ThreadNotFound or AmbiguousThread, with the daemon's reason", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "dev" });
      yield* fixture.world.verbs.human.create({ where: { project: "beta" }, name: "dev" });
      const missing = yield* Effect.flip(
        fixture.world.verbs.human.command(
          ThreadDetach,
          {},
          { to: { reference: { ref: "nobody", where: { project: "alpha" } } } },
        ),
      );
      expect(missing).toMatchObject({
        _tag: "ThreadNotFound",
        reference: "nobody",
        error: { code: "rejected" },
        message: 'No live Thread named "nobody" in project "alpha".',
      });
      const ambiguous = yield* Effect.flip(
        fixture.world.verbs.human.query(AttachDryRun, {}, { ref: "dev" }),
      );
      expect(ambiguous).toMatchObject({
        _tag: "AmbiguousThread",
        reference: "dev",
        error: { code: "rejected" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("fails with SessionUnknown or WrongSpeaker before it connects", () =>
    Effect.gen(function* () {
      const early = unconnected({ kind: "agent", threadId: "t-1", credentials: () => undefined });
      const unknown = yield* Effect.flip(
        early.command(MessageSend, { body: "x" }, { to: { reference: { ref: "x" } } }),
      );
      expect(unknown).toMatchObject({ _tag: "SessionUnknown" });
      expect(yield* Effect.flip(early.query(AttachDryRun, {}, { ref: "x" }))).toMatchObject({
        _tag: "SessionUnknown",
      });
      for (const speaker of [{ kind: "human" }, { kind: "hook", credential: "c" }] as const) {
        const own = yield* Effect.flip(
          unconnected(speaker).command(
            QuestionAsk,
            { question: "Which?" },
            { to: { own: "ask a question" } },
          ),
        );
        expect(own).toMatchObject({ _tag: "WrongSpeaker", speaker: speaker.kind });
        expect(own.message).toBe(`A ${speaker.kind} cannot ask a question.`);
      }
    }),
  );

  it("takes only an operation that carries the sender", () => {
    const verbs = unconnected({ kind: "human" });
    // Built, never run: the type checker is the test.
    const refused = [
      // @ts-expect-error -- thread.show carries no sender: the connection alone attributes it.
      verbs.query(ThreadShow, { ref: "x" }),
      // @ts-expect-error -- a project rename's `from` is a project's name, not a sender.
      verbs.command(ProjectRename, { to: "y" }),
    ];
    expect(refused).toHaveLength(2);
  });
});

describe("The send verb", () => {
  it.effect("sends as the user to a name in the project `where` names", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { thread: target } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "target",
      });
      const { thread, sent } = yield* fixture.world.verbs.human.send({
        to: { ref: "target", where: { project: "alpha" } },
        body: "Hello.",
      });
      expect(thread.id).toBe(target.id);
      expect(sent.outcome).toBe("woke");
      expect((yield* fixture.regent.show(target.id)).recentMessages[0]).toMatchObject({
        body: "Hello.",
        sender: "human",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends as a named Thread, finding a bare name in its own project", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const { verbs } = yield* running(fixture, "lead");
      const { thread: target } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "peer",
      });
      yield* fixture.world.dispatch("thread.create", { project: "beta", name: "peer" });
      const { thread } = yield* verbs.send({ to: { ref: "peer" }, body: "From lead." });
      expect(thread.id).toBe(target.id);
      expect((yield* fixture.regent.show(target.id)).recentMessages[0]).toMatchObject({
        body: "From lead.",
        sender: "alpha:lead",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("fails with ThreadNotFound or AmbiguousThread, with the daemon's reason", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "dev" });
      yield* fixture.world.verbs.human.create({ where: { project: "beta" }, name: "dev" });
      const missing = yield* Effect.flip(
        fixture.world.verbs.human.send({
          to: { ref: "nobody", where: { project: "alpha" } },
          body: "x",
        }),
      );
      expect(missing).toMatchObject({
        _tag: "ThreadNotFound",
        reference: "nobody",
        message: 'No live Thread named "nobody" in project "alpha".',
      });
      const ambiguous = yield* Effect.flip(
        fixture.world.verbs.human.send({ to: { ref: "dev" }, body: "x" }),
      );
      expect(ambiguous).toMatchObject({
        _tag: "AmbiguousThread",
        reference: "dev",
        message:
          '"dev" names a Thread in more than one project: alpha:dev, beta:dev. Use project:name.',
      });
    }).pipe(Effect.scoped),
  );

  it.effect("messages the human only as an agent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { verbs } = yield* running(fixture, "lead");
      const sent = yield* verbs.messageHuman({ body: "A decision, please." });
      expect(sent.outcome).toBe("delivered");
      expect((yield* fixture.regent.inbox()).map((message) => message.body)).toEqual([
        "A decision, please.",
      ]);
      const asHuman = yield* Effect.flip(fixture.world.verbs.human.messageHuman({ body: "x" }));
      expect(asHuman).toMatchObject({ _tag: "WrongSpeaker", speaker: "human" });
      const hook = Verbs.make({ kind: "hook", credential: "c" }, () => Effect.die("not reached"));
      const asHook = yield* Effect.flip(hook.messageHuman({ body: "x" }));
      expect(asHook).toMatchObject({ _tag: "WrongSpeaker", speaker: "hook" });
    }).pipe(Effect.scoped),
  );

  it.effect("fails with SessionUnknown before it reaches the daemon", () =>
    Effect.gen(function* () {
      const early = Verbs.make(
        { kind: "agent", threadId: "t-1", credentials: () => undefined },
        () => Effect.die("not reached"),
      );
      const refused = yield* Effect.flip(early.send({ to: { ref: "x" }, body: "x" }));
      expect(refused).toMatchObject({ _tag: "SessionUnknown" });
    }),
  );
});

describe("The delegate verb", () => {
  it.effect("delegates as the user without a parent, once the isolated workspace is made", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const { delegated, parentId } = yield* fixture.world.verbs.human.delegate({
        where: { project: "alpha" },
        task: "Work in your own checkout.",
        name: "kid",
        isolation: "isolated",
      });
      expect(parentId).toBeUndefined();
      expect(delegated).toMatchObject({
        status: "started",
        thread: { name: "kid", parent: null },
        workspace: { isolation: "isolated", state: "ready" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("delegates as a named Thread, under itself or the parent it names", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { thread: lead, verbs } = yield* running(fixture, "lead");
      const own = yield* verbs.delegate({ task: "Under me.", name: "kid" });
      expect(own.parentId).toBe(lead.id);
      expect(own.delegated).toMatchObject({ thread: { name: "kid", parent: lead.id } });

      const kid = yield* fixture.regent.show("kid");
      const under = yield* verbs.delegate({
        task: "Under kid.",
        name: "grandkid",
        parent: { ref: "kid" },
      });
      expect(under.parentId).toBe(kid.id);
    }).pipe(Effect.scoped),
  );

  it.effect("fails with ParentUnresolved, creating nothing, for a parent that is not found", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { verbs } = yield* running(fixture, "lead");
      const failed = yield* Effect.flip(
        verbs.delegate({ task: "Go.", name: "kid", parent: { ref: "nobody" } }),
      );
      expect(failed).toMatchObject({
        _tag: "ParentUnresolved",
        reference: "nobody",
        error: { _tag: "ThreadNotFound", reference: "nobody" },
      });
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
    }).pipe(Effect.scoped),
  );
});

describe("The stop verb", () => {
  it.effect("stops as the user by name, and as a Thread its child by bare name", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { verbs } = yield* running(fixture, "lead");
      yield* verbs.delegate({ task: "Work.", name: "kid" });
      const asLead = yield* verbs.stop({ thread: { ref: "kid" }, reason: "Not needed." });
      expect(asLead.thread.name).toBe("kid");
      expect(asLead.stopped.stopped.map((stopped) => stopped.thread)).toEqual(["alpha:kid"]);
      expect(asLead.stopped.cancelled).toHaveLength(1);

      const asHuman = yield* fixture.world.verbs.human.stop({
        thread: { ref: "lead", where: { project: "alpha" } },
      });
      expect(asHuman.stopped.stopped.map((stopped) => stopped.thread)).toContain("alpha:lead");
    }).pipe(Effect.scoped),
  );

  it.effect("fails with ThreadNotFound for a name that matches no Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { verbs } = yield* running(fixture, "lead");
      const missing = yield* Effect.flip(verbs.stop({ thread: { ref: "nobody" } }));
      expect(missing).toMatchObject({ _tag: "ThreadNotFound", reference: "nobody" });
    }).pipe(Effect.scoped),
  );
});

/**
 * A pi world whose TUI cannot make a session, as a harness without `newSessionRef`: a Thread with
 * no session is attached only after a first Message starts one headless.
 */
const noTuiSessions = (pi: FakeDriverOptions = {}) =>
  makeWorld({
    projects: {
      alpha: `rex_session = "alpha-rex"\n[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n`,
    },
    pi,
    definitions: (builtIn) =>
      builtIn.map((definition) =>
        definition.name === "pi" && definition.attach !== undefined
          ? { ...definition, attach: { ...definition.attach, newSessionRef: undefined } }
          : definition,
      ),
    drivers: ({ pi }) => ({ pi: pi.driver }),
  });

describe("The create verb", () => {
  it.effect(
    "creates as the user where `where` says, and sends the first Message from the user",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { thread, sent, attached } = yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          name: "fresh",
          message: "First task.",
        });
        expect(thread).toMatchObject({ project: "alpha", name: "fresh", harness: "pi" });
        expect(sent?.outcome).toBe("woke");
        expect(attached).toBeUndefined();
        expect((yield* fixture.regent.show(thread.id)).recentMessages[0]).toMatchObject({
          body: "First task.",
          sender: "human",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("creates as a named Thread, whose permission mode bounds the new one's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { thread: lead } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
        permissionMode: "manual",
      });
      const process = yield* fixture.world.wake(fixture.world.pi, lead.id);
      yield* piTurn(process, "Ready.");
      const refused = yield* Effect.flip(
        fixture.world.verbs.of(process).create({
          where: { project: "alpha" },
          name: "made",
          permissionMode: "bypassPermissions",
        }),
      );
      expect(refused.message).toMatch(/broader than manual, the creating Thread's mode/);
    }).pipe(Effect.scoped),
  );

  it.effect("Attaches before sending, so a Thread whose TUI makes its session is born there", () =>
    Effect.gen(function* () {
      const {
        fake,
        world: { client, layout },
      } = yield* setupAttach();
      const { verbs, dispatched } = recordingHuman(client);
      const { thread, sent, attached } = yield* verbs.create({
        where: { project: "alpha" },
        message: "First task.",
        attach: { origin: "block:origin" },
      });
      expect(dispatched).toEqual(["thread.create", "thread.attach", "message.send"]);
      expect(attached).toMatchObject({ outcome: "attaching", midTurn: false });
      expect(sent).toBeDefined();
      yield* layout.opened(1);
      expect(layout.opens).toHaveLength(1);
      expect(layout.opens[0]!.request).toMatchObject({
        thread: { id: thread.id },
        origin: { block: "block:origin" },
      });
      expect(fake.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("sends between two attaches when the TUI cannot make the Thread's session", () =>
    Effect.gen(function* () {
      const world = yield* noTuiSessions();
      // The second attach comes before the woken process reports its session: the daemon
      // accepts it and hands off once the start has made one (#363).
      const { verbs, dispatched } = recordingHuman(world.client);
      const { sent, attached } = yield* verbs.create({
        where: { project: "alpha" },
        message: "First task.",
        attach: {},
      });
      expect(dispatched).toEqual([
        "thread.create",
        "thread.attach",
        "message.send",
        "thread.attach",
      ]);
      expect(sent?.outcome).toBe("woke");
      expect(attached).toMatchObject({ outcome: "attaching" });
      // The open effect runs until a TUI reports, which none does here, so a drain would wait
      // on it for good.
      yield* world.layout.opened(1);
      expect(world.pi.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("fails with the attach's rejection when there is no Message to start a session", () =>
    Effect.gen(function* () {
      const world = yield* noTuiSessions();
      const failed = yield* Effect.flip(
        world.verbs.human.create({ where: { project: "alpha" }, name: "bare", attach: {} }),
      );
      expect(failed).toMatchObject({
        _tag: "CallFailed",
        message: expect.stringMatching(/has no harness session yet/),
      });
      // The Thread was made; only its attach failed.
      expect((yield* world.regent.show("alpha:bare")).name).toBe("bare");
    }).pipe(Effect.scoped),
  );
});

describe("An attach that waits for the headless start", () => {
  it.effect("ends at a detach, and the first turn carries on headless", () =>
    Effect.gen(function* () {
      const world = yield* noTuiSessions({ holdStarts: true });
      const { thread } = yield* world.verbs.human.create({ where: { project: "alpha" } });
      yield* world.verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      // The attach and detach come while the Message's delivery is starting the process.
      yield* world.pi.startHeld;
      yield* world.verbs.human.attach({ thread: { ref: thread.id } });
      const { detached } = yield* world.verbs.human.detach({ thread: { ref: thread.id } });
      expect(detached.outcome).toBe("closing");

      yield* world.pi.releaseStarts;
      yield* world.drain();
      const detail = yield* world.regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.attach).toBeNull();
      // The layout's pane may have opened at once (#501): its wrapper finds the attach over.
      // The process the Message started still runs its turn: nothing stopped or continued it.
      expect(world.pi.processes).toHaveLength(1);
      expect(world.pi.latest.prompts).toEqual(["First task."]);
      expect(world.pi.latest.exited).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("is given up, with an attention item, when the start makes no session", () =>
    Effect.gen(function* () {
      const world = yield* noTuiSessions();
      const { thread } = yield* world.verbs.human.create({ where: { project: "alpha" } });
      // Every attempt of the first delivery fails to start the process.
      world.pi.failNextStarts(5);
      yield* world.verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      const { attached } = yield* world.verbs.human.attach({ thread: { ref: thread.id } });
      expect(attached).toMatchObject({ outcome: "attaching" });

      yield* world.drain({ advance: true });
      const detail = yield* world.regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.attach).toBeNull();
      // The layout's pane opened at once (#501): its wrapper finds the attach over.
      expect(world.layout.opens).toHaveLength(1);
      expect(yield* world.regent.attention()).toContainEqual(
        expect.objectContaining({
          kind: "attach-failed",
          threadId: thread.id,
          summary: expect.stringMatching(/its headless start made no harness session/),
        }),
      );
    }).pipe(Effect.scoped),
  );
});

describe("The attach and detach verbs", () => {
  it.effect("Attach as the user by name, then detach, and a dry run asks no layout", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, verbs },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const where = { project: "alpha" };
      const preview = yield* verbs.human.attachDryRun({
        thread: { ref: thread.name, where },
        origin: "block:origin",
      });
      expect(preview.thread.id).toBe(thread.id);
      expect(preview.dryRun.request).toMatchObject({ origin: { block: "block:origin" } });
      expect(layout.opens).toHaveLength(0);

      const { attached } = yield* verbs.human.attach({ thread: { ref: thread.name, where } });
      expect(attached).toMatchObject({ outcome: "attaching" });
      yield* layout.opened(1);
      expect(layout.opens).toHaveLength(1);
      const { detached } = yield* verbs.human.detach({ thread: { ref: thread.name, where } });
      expect(detached.outcome).toBe("closing");
    }).pipe(Effect.scoped),
  );

  it.effect("Detaches as a named Thread its child by bare name; ThreadNotFound otherwise", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { verbs } = yield* running(fixture, "lead");
      yield* verbs.delegate({ task: "Work.", name: "kid" });
      const { thread, detached } = yield* verbs.detach({ thread: { ref: "kid" } });
      expect(thread.name).toBe("kid");
      expect(detached.outcome).toBe("headless");
      const missing = yield* Effect.flip(verbs.attach({ thread: { ref: "nobody" } }));
      expect(missing).toMatchObject({ _tag: "ThreadNotFound", reference: "nobody" });
    }).pipe(Effect.scoped),
  );
});

describe("The rename and archive verbs", () => {
  it.effect(
    "as a Thread reach its child by bare name, but not the Thread itself; the user's reach any",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { verbs } = yield* running(fixture, "lead");
        yield* verbs.delegate({ task: "Work.", name: "kid" });
        const { renamed } = yield* verbs.rename({ thread: { ref: "kid" }, name: "helper" });
        expect(renamed).toMatchObject({ name: "helper", previousName: "kid" });
        const self = yield* Effect.flip(verbs.rename({ thread: { ref: "lead" }, name: "boss" }));
        expect(self).toMatchObject({
          _tag: "CallFailed",
          error: { message: expect.stringContaining("cannot rename it") },
        });
        const { thread, archived } = yield* verbs.archive({ thread: { ref: "helper" } });
        expect(thread.name).toBe("helper");
        expect(archived.outcome).toBe("archived");

        const where = { project: "alpha" };
        yield* fixture.world.verbs.human.rename({ thread: { ref: "lead", where }, name: "boss" });
        const asHuman = yield* fixture.world.verbs.human.archive({
          thread: { ref: "boss", where },
        });
        expect(asHuman.archived.archived.map((view) => view.name)).toEqual(["boss"]);
      }).pipe(Effect.scoped),
  );
});

describe("The requests verbs", () => {
  it.effect("show the user every open Request, and a Thread only its own", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { verbs } = yield* running(fixture, "lead");
      const { delegated } = yield* verbs.delegate({ task: "Work.", name: "kid" });
      yield* fixture.world.verbs.human.delegate({
        where: { project: "alpha" },
        task: "Other.",
        name: "x",
      });
      const own = yield* verbs.listRequests();
      expect(own.requests.map((request) => request.responder)).toEqual(["alpha:kid"]);
      const all = yield* fixture.world.verbs.human.listRequests({ all: true });
      expect(all.requests).toHaveLength(2);
      const requestId = "requestId" in delegated ? delegated.requestId : "";
      expect(yield* verbs.showRequest(requestId)).toMatchObject({ id: requestId });
    }).pipe(Effect.scoped),
  );
});
