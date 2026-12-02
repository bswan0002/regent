/**
 * The send, Delegate, and stop verbs (#255), run through the verbs module against the in-process
 * Daemon as Ben and as a named Thread. The agent tools' and the CLI's wording of them are covered
 * where those callers are tested (`messaging.test.ts`, `delegate.test.ts`, `cliText.test.ts`).
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Verbs from "../src/client/Verbs.ts";
import { type DelegateFixture, piTurn, setupDelegate } from "./delegateFixture.ts";

const BETA = '[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n';

/** An idle pi Thread with a live process, to speak as. */
const running = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const thread = yield* fixture.regent.create(name);
    const process = yield* fixture.wake(fixture.pi, thread.id);
    yield* piTurn(process, "Ready.");
    return { thread, process, verbs: fixture.verbs.of(process) };
  });

describe("The send verb", () => {
  it.effect("sends as Ben to a name in the Project `where` names", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const target = yield* fixture.regent.create("target");
      const { thread, sent } = yield* fixture.verbs.ben.send({
        to: { ref: "target", where: { project: "alpha" } },
        body: "Hello.",
      });
      expect(thread.id).toBe(target.id);
      expect(sent.outcome).toBe("woke");
      expect((yield* fixture.regent.show(target.id)).recentMessages[0]).toMatchObject({
        body: "Hello.",
        sender: "ben",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends as a named Thread, finding a bare name in its own Project", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const { verbs } = yield* running(fixture, "lead");
      const target = yield* fixture.regent.create("peer");
      yield* fixture.dispatch("thread.create", { project: "beta", name: "peer" });
      const { thread } = yield* verbs.send({ to: { ref: "peer" }, body: "From lead." });
      expect(thread.id).toBe(target.id);
      expect((yield* fixture.regent.show(target.id)).recentMessages[0]).toMatchObject({
        body: "From lead.",
        sender: "alpha/lead",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("fails with ThreadNotFound or AmbiguousThread, with the Daemon's reason", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      yield* fixture.regent.create("dev");
      yield* fixture.dispatch("thread.create", { project: "beta", name: "dev" });
      const missing = yield* Effect.flip(
        fixture.verbs.ben.send({ to: { ref: "nobody", where: { project: "alpha" } }, body: "x" }),
      );
      expect(missing).toMatchObject({
        _tag: "ThreadNotFound",
        reference: "nobody",
        message: 'No live Thread named "nobody" in Project "alpha".',
      });
      const ambiguous = yield* Effect.flip(
        fixture.verbs.ben.send({ to: { ref: "dev" }, body: "x" }),
      );
      expect(ambiguous).toMatchObject({
        _tag: "AmbiguousThread",
        reference: "dev",
        message:
          '"dev" names a Thread in more than one Project: alpha/dev, beta/dev. Use project/name.',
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
      const asBen = yield* Effect.flip(fixture.verbs.ben.messageHuman({ body: "x" }));
      expect(asBen).toMatchObject({ _tag: "WrongSpeaker", speaker: "ben" });
      const hook = Verbs.make({ kind: "hook", credential: "c" }, () => Effect.die("not reached"));
      const asHook = yield* Effect.flip(hook.messageHuman({ body: "x" }));
      expect(asHook).toMatchObject({ _tag: "WrongSpeaker", speaker: "hook" });
    }).pipe(Effect.scoped),
  );

  it.effect("fails with SessionUnknown before it reaches the Daemon", () =>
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

describe("The Delegate verb", () => {
  it.effect("delegates as Ben without a Parent, once the isolated Workspace is made", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const { delegated, parentId } = yield* fixture.verbs.ben.delegate({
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

  it.effect("delegates as a named Thread, under itself or the Parent it names", () =>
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

  it.effect("fails with ParentUnresolved, creating nothing, for a Parent that is not found", () =>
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
  it.effect("stops as Ben by name, and as a Thread its Child by bare name", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { verbs } = yield* running(fixture, "lead");
      yield* verbs.delegate({ task: "Work.", name: "kid" });
      const asLead = yield* verbs.stop({ thread: { ref: "kid" }, reason: "Not needed." });
      expect(asLead.thread.name).toBe("kid");
      expect(asLead.stopped.stopped.map((stopped) => stopped.thread)).toEqual(["alpha/kid"]);
      expect(asLead.stopped.cancelled).toHaveLength(1);

      const asBen = yield* fixture.verbs.ben.stop({
        thread: { ref: "lead", where: { project: "alpha" } },
      });
      expect(asBen.stopped.stopped.map((stopped) => stopped.thread)).toContain("alpha/lead");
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
