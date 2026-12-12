/**
 * Changing a Thread's harness in place (#851, ADR-0025), at the daemon socket: `thread.set`
 * with a harness. pi and Codex run on one fake driver, so their sessions have distinct names, as
 * real ones do; Claude, whose turns come from its hooks, runs on its own.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { hooksOf, piTurn } from "./createFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { crashImage, rejected, tempStateDir } from "./harness.ts";
import { makeWorld, type WorldOptions } from "./world.ts";

const LEAD_ROLE = `harness = "pi"
instructions = "Lead the work."
[launch]
args = ["--no-themes"]
env = { LEAD_ENV = "1" }
`;

const setup = (options: WorldOptions = {}) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "pi"\nmodel = "pi/model"\n` },
      roles: { lead: LEAD_ROLE, worker: `harness = "pi"\n` },
      drivers: ({ pi, claude }) => ({
        pi: pi.driver,
        claude: claude.driver,
        codex: pi.driver,
        opencode: pi.driver,
      }),
      ...options,
    });
    const set = (
      threadId: string,
      payload: {
        readonly harness?: string;
        readonly brief?: boolean;
        readonly model?: string;
        readonly effort?: string | null;
        readonly parent?: string | null;
      },
    ) => world.dispatch("thread.set", payload, threadId);
    const { human } = world.verbs;
    const create = (input: { readonly role: string; readonly task?: string }) =>
      human
        .create({ where: { project: "alpha" }, name: input.role, ...input })
        .pipe(Effect.map((created) => created.thread));
    const send = (threadId: string, body: string) => human.send({ to: { ref: threadId }, body });
    const requests = world
      .query("request.list", { all: true })
      .pipe(Effect.map((list) => list.requests));
    return { world, set, create, send, requests, show: world.regent.show };
  });

/** A lead with one finished turn, and a child working on a Request from it. */
const leadWithChild = (options: WorldOptions = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setup(options);
    const { world, create } = fixture;
    const lead = yield* create({ role: "lead" });
    const first = yield* world.wake(world.pi, lead.id, "Plan the release.");
    yield* first.startTurn;
    const link = yield* world.linkOf(first);
    yield* link.create({ role: "worker", task: "Write the changelog." });
    yield* first.endTurn("completed", "Waiting for the worker.");
    yield* first.handled;
    yield* world.drain();
    const child = world.pi.processes.find((process) => process.spec.threadId !== lead.id)!;
    return { ...fixture, lead, first, child };
  });

/** A lead on Claude with one finished turn. */
const claudeLead = Effect.gen(function* () {
  const fixture = yield* setup({
    roles: {
      lead: `harness = "claude"\ninstructions = "Lead the work."\n`,
      worker: `harness = "pi"\n`,
    },
  });
  const { world, create } = fixture;
  const lead = yield* create({ role: "lead" });
  const claude = yield* world.wake(world.claude, lead.id, "Hello.");
  const hooks = hooksOf(claude);
  yield* hooks.prompt("p1", claude.prompts[0]!);
  yield* hooks.stop("p1", "Hi.");
  yield* claude.result({ outcome: "completed", promptRefs: [claude.promptRefs[0]!] });
  yield* claude.handled;
  yield* world.drain();
  return { ...fixture, lead, claude, hooks };
});

const newest = (processes: ReadonlyArray<FakeProcess>, threadId: string) =>
  processes.findLast((process) => process.spec.threadId === threadId)!;

describe("regent set --harness", () => {
  it.effect(
    "changes an idle Thread's harness in place, with its identity, children, and Requests",
    () =>
      Effect.gen(function* () {
        const { world, set, show, send, requests, lead, first, child } = yield* leadWithChild();
        const before = yield* show(lead.id);

        const result = yield* set(lead.id, {
          harness: "codex",
          model: "gpt-6.3",
          effort: "medium",
        });
        expect(result.thread.swap).toEqual({
          harness: "codex",
          model: "gpt-6.3",
          effort: "medium",
          brief: false,
        });
        yield* world.drain();

        expect(first.exited).toBe(true);
        const after = yield* show(lead.id);
        expect(after).toMatchObject({
          id: before.id,
          name: before.name,
          parent: before.parent,
          role: "lead",
          workspace: before.workspace,
          harness: "codex",
          model: "gpt-6.3",
          effort: "medium",
          session: { current: null, superseded: [first.sessionRef] },
          returnsTo: { harness: "pi", model: "pi/model" },
        });
        expect(after.swap).toBeUndefined();
        expect((yield* show(child.spec.threadId)).parent).toBe(lead.id);
        expect(yield* requests).toMatchObject([{ state: "open", requester: "alpha:lead" }]);

        // The child's Reply wakes the Thread on its new harness, in a new session.
        yield* piTurn(child, "The changelog is written.");
        yield* world.drain();
        const second = newest(world.pi.processes, lead.id);
        expect(second.spec).toMatchObject({ model: "gpt-6.3", effort: "medium" });
        expect(second.spec.sessionRef).toBeUndefined();
        // Codex holds the role in its session's instructions.
        expect(second.spec.roleInstructions).toContain("Lead the work.");
        expect(second.prompts).toHaveLength(1);
        expect(second.prompts[0]).toContain(
          "changed harness from pi (pi/model) to codex (gpt-6.3)",
        );
        expect(second.prompts[0]).toContain("The changelog is written.");
        // The Request that Reply ended is not among those it is told are open.
        expect(second.prompts[0]).not.toContain("still open");
        expect(second.prompts[0]).not.toContain("(request) to");
        // No earlier conversation is translated into the new session.
        expect(second.prompts[0]).not.toContain("Plan the release.");
        expect(second.prompts[0]).not.toContain("Waiting for the worker.");

        yield* piTurn(second, "Released.");
        yield* send(lead.id, "Thanks.");
        yield* world.drain();
        expect(second.prompts[1]).toBe("Thanks.");
        expect(yield* world.regent.attention()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("gives the role again to a harness that takes it in a prompt, once", () =>
    Effect.gen(function* () {
      const { world, set, send, create, show } = yield* setup();
      const lead = yield* create({ role: "lead" });
      yield* piTurn(yield* world.wake(world.pi, lead.id, "Hello."), "Hi.");
      yield* set(lead.id, { harness: "codex" });
      yield* world.drain();
      expect(yield* show(lead.id)).toMatchObject({ harness: "codex", model: null, effort: null });
      yield* piTurn(yield* world.wake(world.pi, lead.id, "On Codex."), "Yes.");

      yield* set(lead.id, { harness: "pi", model: "other/model:medium" });
      yield* world.drain();
      yield* send(lead.id, "Back on pi.");
      yield* world.drain();
      const back = newest(world.pi.processes, lead.id);
      expect(back.spec.model).toBe("other/model:medium");
      // A finished swap is not undone: pi starts a new session too.
      expect(back.spec.sessionRef).toBeUndefined();
      expect(back.prompts[0]!.split("Lead the work.")).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("with --brief, the outgoing agent writes one, and what arrives meanwhile waits", () =>
    Effect.gen(function* () {
      const { world, set, send, show, requests, lead, first, child } = yield* leadWithChild();
      expect((yield* set(lead.id, { harness: "codex", brief: true })).thread.swap).toMatchObject({
        brief: true,
      });
      yield* world.drain();
      expect(first.prompts).toHaveLength(2);
      expect(first.prompts[1]).toContain("Write it a brief");

      yield* first.startTurn;
      expect((yield* send(lead.id, "How is it going?")).sent).toMatchObject({
        outcome: "queued",
        fallback: expect.stringContaining("changing harness"),
      });
      yield* piTurn(child, "The changelog is written.");
      yield* world.drain();
      expect(first.prompts).toHaveLength(2);

      yield* first.endTurn("completed", "We are releasing 2.0. The tag is next.");
      yield* first.handled;
      yield* world.drain();
      expect(first.exited).toBe(true);
      const second = newest(world.pi.processes, lead.id);
      expect(second.prompts).toHaveLength(1);
      const [prompt] = second.prompts;
      expect(prompt).toContain(
        "<regent-brief>\nWe are releasing 2.0. The tag is next.\n</regent-brief>",
      );
      expect(prompt).toContain("How is it going?");
      expect(prompt).toContain("The changelog is written.");
      expect((yield* show(lead.id)).harness).toBe("codex");
      expect((yield* requests).map((request) => request.state)).toEqual(["replied"]);
    }).pipe(Effect.scoped),
  );

  it.effect("never sends the brief as the Reply of a Request the Thread serves", () =>
    Effect.gen(function* () {
      const { world, set, create, requests } = yield* setup();
      const lead = yield* create({ role: "lead", task: "Ship the release." });
      yield* world.drain();
      const first = newest(world.pi.processes, lead.id);
      yield* first.startTurn;
      const link = yield* world.linkOf(first);
      yield* link.create({ role: "worker", task: "Write the changelog." });
      yield* first.endTurn("completed", "Waiting.");
      yield* first.handled;
      yield* world.drain();
      const child = world.pi.processes.find((process) => process.spec.threadId !== lead.id)!;

      yield* set(lead.id, { harness: "codex", brief: true });
      yield* world.drain();
      yield* first.startTurn;
      // Nothing is outstanding any more when the brief's turn ends.
      yield* piTurn(child, "Written.");
      yield* world.drain();
      yield* first.endTurn("completed", "The brief.");
      yield* first.handled;
      yield* world.drain();
      const shipping = (all: ReadonlyArray<{ task: string; state: string }>) =>
        all.find((request) => request.task === "Ship the release.");
      expect(shipping(yield* requests)).toMatchObject({ state: "open" });

      const second = newest(world.pi.processes, lead.id);
      expect(second.prompts[0]).toContain("Ship the release.");
      yield* piTurn(second, "Shipped.");
      yield* world.drain();
      expect(shipping(yield* requests)).toMatchObject({ state: "replied" });
    }).pipe(Effect.scoped),
  );

  it.effect("waits for Claude's check of the brief's turn before it changes the harness", () =>
    Effect.gen(function* () {
      const { world, set, show, lead, claude, hooks } = yield* claudeLead;
      yield* set(lead.id, { harness: "pi", brief: true });
      yield* world.drain();
      yield* hooks.prompt("p2", claude.prompts[1]!);
      yield* hooks.stop("p2", "The brief.");
      yield* world.drain();
      expect((yield* show(lead.id)).harness).toBe("claude");
      yield* claude.result({ outcome: "completed", promptRefs: [claude.promptRefs[1]!] });
      yield* claude.handled;
      yield* world.drain();
      expect((yield* show(lead.id)).harness).toBe("pi");
      const pi = yield* world.wake(world.pi, lead.id, "Go on.");
      expect(pi.prompts[0]).toContain("<regent-brief>\nThe brief.\n</regent-brief>");
      expect(pi.prompts[0]).toContain("Lead the work.");
    }).pipe(Effect.scoped),
  );

  it.effect("stays on its harness when the brief's turn fails, and delivers what waited", () =>
    Effect.gen(function* () {
      const { world, set, send, show, lead, first } = yield* leadWithChild();
      yield* set(lead.id, { harness: "codex", brief: true });
      yield* world.drain();
      yield* first.startTurn;
      yield* send(lead.id, "Still there?");
      yield* first.endTurn("failed");
      yield* first.handled;
      yield* world.drain();
      const after = yield* show(lead.id);
      expect(after.harness).toBe("pi");
      expect(after.swap).toBeUndefined();
      expect(after.session.current).toBe(first.sessionRef);
      expect(first.prompts.at(-1)).toBe("Still there?");
      expect((yield* world.regent.attention()).map((item) => item.kind)).toContain("swap-failed");
    }).pipe(Effect.scoped),
  );

  it.effect("goes back to its old harness and session when the new one cannot start", () =>
    Effect.gen(function* () {
      const { world, set, send, show, requests, lead, first, child } = yield* leadWithChild();
      yield* set(lead.id, { harness: "codex", model: "gpt-6.3" });
      yield* world.drain();
      world.pi.failNextStarts(5);
      yield* send(lead.id, "Carry on.");
      yield* world.drain({ advance: true });

      const after = yield* show(lead.id);
      expect(after).toMatchObject({
        harness: "pi",
        model: "pi/model",
        session: { current: first.sessionRef, superseded: [] },
      });
      const back = newest(world.pi.processes, lead.id);
      expect(back.spec.sessionRef).toBe(first.sessionRef);
      expect(back.prompts).toEqual(["Carry on."]);
      const [item] = yield* world.regent.attention();
      expect(item).toMatchObject({ kind: "swap-failed", thread: "alpha:lead" });
      expect(item!.summary).toContain("fake start failure");

      yield* piTurn(back, "Carrying on.");
      yield* piTurn(child, "The changelog is written.");
      yield* world.drain();
      expect(back.prompts.at(-1)).toContain("The changelog is written.");
      expect(yield* requests).toMatchObject([{ state: "replied" }]);
      yield* send(lead.id, "Good.");
      expect(yield* world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "goes back when the new harness dies before its first turn, or refuses the prompt",
    () =>
      Effect.gen(function* () {
        const { world, set, send, show, lead, first } = yield* leadWithChild();
        yield* set(lead.id, { harness: "codex" });
        yield* world.drain();
        const dying = yield* world.wake(world.pi, lead.id, "One.");
        yield* dying.exit(1);
        yield* dying.released;
        yield* world.drain();
        expect((yield* show(lead.id)).harness).toBe("pi");
        const back = newest(world.pi.processes, lead.id);
        expect(back.spec.sessionRef).toBe(first.sessionRef);
        expect(back.prompts).toEqual(["One."]);
        yield* piTurn(back, "Done.");

        yield* set(lead.id, { harness: "codex" });
        yield* world.drain();
        world.pi.failNextWrites(1, "refused");
        yield* send(lead.id, "Two.");
        yield* world.drain();
        expect((yield* show(lead.id)).harness).toBe("pi");
        expect(newest(world.pi.processes, lead.id).prompts).toEqual(["Two."]);
      }).pipe(Effect.scoped),
  );

  it.effect("stays when the new harness's record shows it read the Message before it died", () =>
    Effect.gen(function* () {
      const { world, set, show, lead } = yield* leadWithChild();
      yield* set(lead.id, { harness: "codex" });
      yield* world.drain();
      world.settleWith(() => "read");
      const dying = yield* world.wake(world.pi, lead.id, "Tag it.");
      yield* dying.exit(1);
      yield* dying.released;
      yield* world.drain();
      expect((yield* show(lead.id)).harness).toBe("codex");
      const next = newest(world.pi.processes, lead.id);
      expect(next.spec.sessionRef).toBe(dying.sessionRef);
      expect(next.prompts.join()).not.toContain("Tag it.");
    }).pipe(Effect.scoped),
  );

  it.effect("goes back when the new harness keeps dying mid-turn, and its Request stays open", () =>
    Effect.gen(function* () {
      const { world, set, create, requests, show } = yield* setup();
      const lead = yield* create({ role: "lead", task: "Ship the release." });
      yield* world.drain();
      const first = newest(world.pi.processes, lead.id);
      yield* first.startTurn;
      yield* first.endTurn("interrupted");
      yield* first.handled;
      yield* world.drain();
      yield* set(lead.id, { harness: "codex" });
      yield* world.drain();
      yield* world.verbs.human.send({ to: { ref: lead.id }, body: "Go on." });
      for (let deaths = 0; deaths < 4; deaths++) {
        yield* world.drain();
        const dying = newest(world.pi.processes, lead.id);
        yield* dying.startTurn;
        yield* dying.exit(1);
        yield* dying.released;
      }
      yield* world.drain();
      expect((yield* show(lead.id)).harness).toBe("pi");
      expect(yield* requests).toMatchObject([{ state: "open" }]);
      const back = newest(world.pi.processes, lead.id);
      expect(back.spec.sessionRef).toBe(first.sessionRef);
      expect(back.prompts[0]).toContain("finish the Request you serve");
      expect(back.prompts[0]).toContain("Ship the release.");
    }).pipe(Effect.scoped),
  );

  it.effect("is refused for a Thread that is not idle, and changes nothing", () =>
    Effect.gen(function* () {
      const { world, set, create, show } = yield* setup();
      const lead = yield* create({ role: "lead" });
      const refusal = (payload: Parameters<typeof set>[1]) =>
        rejected(set(lead.id, payload)).pipe(Effect.map((error) => error.error.message));
      expect(yield* refusal({ harness: "gemini" })).toContain("gemini");
      expect(yield* refusal({ brief: true, model: "m" })).toContain("--brief goes with a change");
      expect(yield* refusal({ harness: "codex", brief: true })).toContain("has not run yet");
      const process = yield* world.wake(world.pi, lead.id);
      yield* process.startTurn;
      yield* process.handled;
      expect(yield* refusal({ harness: "codex" })).toContain("only while it is idle");
      yield* process.endTurn("completed", "Done.");
      yield* process.handled;
      yield* world.drain();
      expect(yield* refusal({ harness: "claude", effort: "off" })).toContain(
        "claude harness takes",
      );
      expect(yield* show(lead.id)).toMatchObject({ harness: "pi", model: "pi/model" });
      expect(process.exited).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("hands over no Request that was cancelled after the swap", () =>
    Effect.gen(function* () {
      const { world, set, create, requests } = yield* setup();
      const lead = yield* create({ role: "lead", task: "Ship the release." });
      yield* world.drain();
      const first = newest(world.pi.processes, lead.id);
      yield* first.startTurn;
      yield* first.endTurn("interrupted");
      yield* first.handled;
      yield* world.drain();
      yield* set(lead.id, { harness: "codex" });
      yield* world.drain();
      yield* world.verbs.human.stop({ thread: { ref: lead.id } });
      expect(yield* requests).toMatchObject([{ state: "cancelled" }]);
      const second = yield* world.wake(world.pi, lead.id, "Something else.");
      expect(second.prompts[0]).toContain("changed harness from pi");
      expect(second.prompts[0]).not.toContain("serving Request");
    }).pipe(Effect.scoped),
  );

  it.effect("changes again before a first turn, with the brief, and goes back to the first", () =>
    Effect.gen(function* () {
      const { world, set, send, show, lead, first } = yield* leadWithChild();
      yield* set(lead.id, { harness: "codex", brief: true });
      yield* world.drain();
      yield* piTurn(first, "The tag is next.");
      yield* world.drain();
      yield* set(lead.id, { harness: "opencode" });
      yield* world.drain();
      expect(yield* show(lead.id)).toMatchObject({
        harness: "opencode",
        returnsTo: { harness: "pi" },
      });
      const third = yield* world.wake(world.pi, lead.id, "Go on.");
      expect(third.prompts[0]).toContain("<regent-brief>\nThe tag is next.\n</regent-brief>");
      yield* third.exit(1);
      yield* third.released;
      yield* world.drain();
      expect(yield* show(lead.id)).toMatchObject({
        harness: "pi",
        session: { current: first.sessionRef },
      });
      expect((yield* show(lead.id)).returnsTo).toBeUndefined();
      yield* send(lead.id, "Still you?");
    }).pipe(Effect.scoped),
  );

  it.effect("is called off by a stop during the brief", () =>
    Effect.gen(function* () {
      const { world, set, show, lead, first } = yield* leadWithChild();
      yield* set(lead.id, { harness: "codex", brief: true });
      yield* world.drain();
      yield* first.startTurn;
      yield* first.handled;
      yield* world.verbs.human.stop({ thread: { ref: lead.id } });
      yield* first.interrupted(1);
      yield* first.endTurn("interrupted");
      yield* first.handled;
      yield* world.drain();
      const after = yield* show(lead.id);
      expect(after.harness).toBe("pi");
      expect(after.swap).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("is called off by an archive during the brief", () =>
    Effect.gen(function* () {
      const { world, set, show, lead, first } = yield* leadWithChild();
      yield* set(lead.id, { harness: "codex", brief: true });
      yield* world.drain();
      yield* first.startTurn;
      yield* first.handled;
      yield* world.verbs.human.archive({ thread: { ref: lead.id }, force: true });
      yield* world.drain({ advance: true });
      const after = yield* show(lead.id);
      expect(after.harness).toBe("pi");
      expect(after.swap).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("drops a Claude brief whose process ends before it confirms the turn", () =>
    Effect.gen(function* () {
      const { world, set, show, lead, claude, hooks } = yield* claudeLead;
      yield* set(lead.id, { harness: "pi", brief: true });
      yield* world.drain();
      yield* hooks.prompt("p2", claude.prompts[1]!);
      yield* hooks.stop("p2", "API Error: 500");
      yield* claude.exit(1);
      yield* claude.released;
      yield* world.drain();
      const after = yield* show(lead.id);
      expect(after.harness).toBe("claude");
      expect(after.swap).toBeUndefined();
      expect((yield* world.regent.attention()).map((item) => item.kind)).toContain("swap-failed");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a notice that arrives before the brief's turn for the incoming agent", () =>
    Effect.gen(function* () {
      const { world, set, create, lead, claude, hooks } = yield* claudeLead;
      const other = yield* create({ role: "worker" });
      yield* set(lead.id, { harness: "pi", brief: true });
      yield* set(other.id, { parent: lead.id });
      yield* world.drain();
      const joined = yield* hooks.prompt("p2", claude.prompts[1]!);
      expect(joined ?? "").not.toContain("under you");
      yield* hooks.stop("p2", "The brief.");
      yield* claude.result({ outcome: "completed", promptRefs: [claude.promptRefs[1]!] });
      yield* claude.handled;
      yield* world.drain();
      const pi = yield* world.wake(world.pi, lead.id, "Go on.");
      expect(pi.prompts[0]).toContain("under you");
    }).pipe(Effect.scoped),
  );

  it.effect("takes a new parent with it, and another while the brief is written (#850)", () =>
    Effect.gen(function* () {
      const { world, set, create, show, lead } = yield* leadWithChild();
      const boss = yield* create({ role: "worker" });

      const result = yield* set(lead.id, {
        harness: "codex",
        model: "gpt-6.3",
        brief: true,
        parent: boss.id,
      });
      expect(result.moved).toMatchObject({ from: null, to: { id: boss.id } });
      yield* world.drain();
      expect(yield* show(lead.id)).toMatchObject({ harness: "pi", parent: boss.id });

      yield* set(lead.id, { parent: null });
      yield* piTurn(newest(world.pi.processes, lead.id), "The brief.");
      yield* world.drain();
      expect(yield* show(lead.id)).toMatchObject({ harness: "codex", parent: null });
    }),
  );

  it.effect("leaves out role launch args the new harness does not take, and says so", () =>
    Effect.gen(function* () {
      const { world, set, create } = yield* setup();
      const lead = yield* create({ role: "lead" });
      const first = yield* world.wake(world.pi, lead.id);
      expect(first.spec.launchArgs).toEqual(["--no-themes"]);
      yield* piTurn(first, "Hi.");
      const result = yield* set(lead.id, { harness: "claude" });
      expect(result.note).toContain("[launch] args are for pi");
      yield* world.drain();
      const claude = yield* world.wake(world.claude, lead.id);
      expect(claude.spec.launchArgs ?? []).toEqual([]);
      expect(claude.spec.env["LEAD_ENV"]).toBe("1");
    }).pipe(Effect.scoped),
  );

  it.effect("survives a daemon crash while the outgoing agent writes the brief", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
      const old = yield* leadWithChild(dirs).pipe(Scope.provide(scope));
      yield* old.set(old.lead.id, { harness: "codex", brief: true });
      yield* old.world.drain();
      yield* old.first.startTurn;
      yield* old.send(old.lead.id, "Still there?");
      yield* old.first.handled;
      const image = yield* crashImage(dirs.stateDir);
      yield* Scope.close(scope, Exit.void);
      yield* image.restore;

      const next = yield* setup(dirs);
      yield* next.world.drain();
      const after = yield* next.show(old.lead.id);
      expect(after.harness).toBe("pi");
      expect(after.swap).toBeUndefined();
      expect(newest(next.world.pi.processes, old.lead.id).prompts.join()).toContain("Still there?");
      expect((yield* next.world.regent.attention()).map((item) => item.kind)).toContain(
        "swap-failed",
      );
    }).pipe(Effect.scoped),
  );
});
