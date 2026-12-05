/**
 * Settled Threads (#511): `regent settle` and `regent unsettle`, driven over the daemon socket as
 * the CLI drives them, and the CLI itself run in-process (`cliInProcess.ts`). Fake pi drivers play
 * every Thread. A settled Thread is live: it keeps its name, inbox, Requests, workspace, and TUI,
 * and only the default views leave it out. A delivery that wakes it, or the user's attach, puts it
 * back in play.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Verbs from "../src/client/Verbs.ts";
import { projectWhere, scopeFleet } from "../src/fleet/scope.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { MessageSend, type PeekEvent } from "../src/headless/operations.ts";
import { ThreadSettle } from "../src/threads/operations.ts";
import { setupAttach, setupFamily } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { type DelegateFixture, piTurn, setupDelegate } from "./delegateFixture.ts";
import { connect, rejected } from "./harness.ts";
import { makeWorld } from "./world.ts";

const OK: HookOutcome = { ok: true };

/** A Thread with a live process and adapter, idle after its first turn. */
const agent = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const thread = (yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name }))
      .thread;
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    yield* fixture.world.drain();
    return { thread, process, link };
  });

/** lead, idle, with a child kid that has replied and is idle too. */
const leadAndKid = (fixture: DelegateFixture) =>
  Effect.gen(function* () {
    const lead = yield* agent(fixture, "lead");
    expect((yield* lead.link.delegate({ task: "Check it.", name: "kid" })).isError).toBe(false);
    yield* fixture.world.drain();
    const kid = yield* fixture.regent.show("kid");
    const kidProcess = yield* fixture.world.processOf(fixture.world.pi, kid.id);
    yield* piTurn(kidProcess, "Checked.");
    yield* fixture.world.drain();
    expect(lead.process.prompts).toHaveLength(2);
    yield* piTurn(lead.process, "Noted.");
    yield* fixture.world.drain();
    return { lead, kid, kidProcess };
  });

const settle =
  (fixture: { readonly verbs: { readonly human: Verbs.Verbs<never, never> } }) =>
  (threadId: string, ifIdle = false) =>
    fixture.verbs.human
      .settle({ thread: { ref: threadId }, ifIdle })
      .pipe(Effect.map(({ settled }) => settled));

const listed = (fixture: DelegateFixture, settled: boolean) =>
  fixture.world.query("thread.list", { project: "alpha" }).pipe(
    // The fleet holds settled Threads (#689); a client's view leaves them out, as `regent list` does.
    Effect.map((list) =>
      scopeFleet({ ...list, attention: [] }, { where: projectWhere("alpha"), settled }).threads.map(
        (thread) => thread.name,
      ),
    ),
  );

describe("regent settle", () => {
  it.effect("hides an idle Thread from the list, which --settled and regent_threads keep", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { lead, kid, kidProcess } = yield* leadAndKid(fixture);
      // Settling never cascades: lead's child stays in play.
      expect((yield* settle(fixture.world)(lead.thread.id)).outcome).toBe("settled");
      expect((yield* fixture.regent.show("kid")).settledAt).toBeNull();
      yield* fixture.world.verbs.human.unsettle({ thread: { ref: lead.thread.id } });

      const result = yield* settle(fixture.world)(kid.id);
      expect(result).toMatchObject({ outcome: "settled", busy: [], thread: { id: kid.id } });
      expect(result.thread.settledAt).not.toBeNull();
      expect(yield* listed(fixture, false)).toEqual(["lead"]);
      expect(yield* listed(fixture, true)).toEqual(["lead", "kid"]);
      const shown = yield* fixture.regent.show("kid");
      expect(shown.settledAt).toBe(result.thread.settledAt);
      // Nothing else changed: its process, name, and workspace stay.
      yield* fixture.world.drain();
      expect(kidProcess.stopRequested).toBe(false);
      expect(shown.workspace).toEqual(kid.workspace);
      expect(shown.archivedAt).toBeNull();

      const threads = yield* lead.link.threads;
      const line = threads.text.split("\n").find((text) => text.startsWith("- kid"));
      expect(line).toContain("settled");

      // Settling it again changes nothing, so a hook may run it twice.
      expect(yield* settle(fixture.world)(kid.id)).toMatchObject({
        outcome: "already-settled",
        thread: { settledAt: result.thread.settledAt },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Thread with a turn running or Requests open, and --if-idle says why", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "lead");
      expect((yield* lead.link.delegate({ task: "Write it.", name: "kid" })).isError).toBe(false);
      yield* fixture.world.drain();
      const kid = yield* fixture.regent.show("kid");
      const kidProcess = yield* fixture.world.processOf(fixture.world.pi, kid.id);
      yield* kidProcess.startTurn;
      yield* kidProcess.handled;
      yield* fixture.world.drain();

      const refused = yield* rejected(fixture.world.dispatch("thread.settle", {}, kid.id));
      expect(refused.error.message).toBe(
        "alpha/kid has work outstanding, so it was not settled. alpha/kid is mid-turn. alpha/kid has 1 open Request to answer.",
      );
      const busy = yield* settle(fixture.world)(lead.thread.id, true);
      expect(busy.outcome).toBe("busy");
      expect(busy.busy.map((item) => item.reason)).toEqual([
        "alpha/lead waits on 1 open Request it sent.",
      ]);
      expect(busy.thread.settledAt).toBeNull();
      expect(yield* listed(fixture, false)).toEqual(["lead", "kid"]);
      for (const id of [lead.thread.id, kid.id]) {
        expect((yield* fixture.regent.show(id)).settledAt).toBeNull();
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an idle Thread with Messages still in its inbox", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const a = yield* agent(fixture, "a");
      const b = yield* agent(fixture, "b");
      // The first Message spends b's one wake; the second is held until the human speaks.
      expect((yield* a.link.send({ to: "b", body: "Look at this." })).isError).toBe(false);
      yield* fixture.world.drain();
      yield* piTurn(b.process, "Looked.");
      yield* fixture.world.drain();
      expect((yield* a.link.send({ to: "b", body: "And this." })).isError).toBe(false);
      yield* fixture.world.drain();

      const result = yield* settle(fixture.world)(b.thread.id, true);
      expect(result.busy.map((item) => item.reason)).toEqual([
        "alpha/b has 1 undelivered Message.",
      ]);
      expect((yield* fixture.regent.show("b")).settledAt).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Thread blocked on an approval", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        projects: { alpha: '[defaults]\nharness = "claude"\nmodel = "model-a"\n' },
        drivers: (fakes) => ({ claude: fakes.claude.driver }),
      });
      const thread = (yield* world.verbs.human.create({ where: { project: "alpha" } })).thread;
      const process = yield* world.wake(world.claude, thread.id, "Write the file.");
      yield* process.requestApproval({
        requestId: "toolu_1",
        tool: "Write",
        input: { file_path: "/tmp/out.txt", content: "hi" },
        title: "Claude wants to write out.txt",
      });
      yield* process.handled;
      yield* world.drain();

      const result = yield* settle(world)(thread.id, true);
      expect(result.busy.map((item) => item.kind)).toContain("blocked-on-approval");
      expect((yield* world.regent.show(thread.id)).settledAt).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("settles an attached Thread and leaves its TUI open", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      yield* fixture.attachRunning(thread.id);

      expect((yield* settle(fixture.world)(thread.id)).outcome).toBe("settled");
      yield* fixture.world.drain();
      const shown = yield* fixture.world.regent.show(thread.id);
      expect(shown.settledAt).not.toBeNull();
      expect(shown.mode).toBe("attached");
      expect(shown.attach).toMatchObject({ status: "running" });
      expect(shown.attach?.closingBy).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("reaches an agent's descendants only", () =>
    Effect.gen(function* () {
      const {
        parent,
        child,
        asParent,
        asChild,
        world: { dispatch },
      } = yield* setupFamily();
      for (const verb of ["thread.settle", "thread.unsettle"] as const) {
        const refused = yield* rejected(dispatch(verb, { from: asChild }, parent.id));
        const name = verb.slice("thread.".length);
        expect(refused.error.message).toMatch(
          new RegExp(
            `is not a descendant of .*, so .* cannot ${name} it: an agent may ${name} only its own children`,
          ),
        );
      }
      expect(yield* dispatch("thread.settle", { from: asParent }, child.id)).toMatchObject({
        outcome: "settled",
      });
      expect(yield* dispatch("thread.unsettle", { from: asParent }, child.id)).toMatchObject({
        outcome: "unsettled",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves settled children out of max_live_children", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ project: "max_live_children = 1" });
      const { lead, kid } = yield* leadAndKid(fixture);
      const refused = yield* lead.link.delegate({ task: "Two." });
      expect(refused.text).toContain("Settle or archive finished children");

      yield* settle(fixture.world)(kid.id);
      const second = yield* lead.link.delegate({ task: "Two.", name: "second" });
      expect(second.isError, second.text).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("unsettling", () => {
  it.effect(
    "a Message or a Reply wakes and unsettles a Thread, and a quiet Message does neither",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          config: '[hooks]\npost-unsettle = ["unsettled"]',
        });
        const lead = yield* agent(fixture, "lead");
        const other = yield* agent(fixture, "other");
        yield* settle(fixture.world)(lead.thread.id);

        // other delegates under lead: lead hears of it quietly, and stays settled and asleep.
        const delegated = yield* other.link.delegate({
          task: "Check it.",
          name: "kid",
          parent: "lead",
        });
        expect(delegated.isError, delegated.text).toBe(false);
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(1);
        expect((yield* fixture.regent.show("lead")).settledAt).not.toBeNull();

        // kid's Reply wakes lead, which is in play again.
        const kid = yield* fixture.regent.show("kid");
        const kidProcess = yield* fixture.world.processOf(fixture.world.pi, kid.id);
        yield* piTurn(kidProcess, "Checked.");
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(2);
        expect((yield* fixture.regent.show("lead")).settledAt).toBeNull();
        expect(fixture.world.hooks.runs.map((run) => run.payload.event)).toEqual(["post-unsettle"]);
        yield* piTurn(lead.process, "Noted.");
        yield* fixture.world.drain();

        // A Message from the human wakes and unsettles it too.
        yield* settle(fixture.world)(lead.thread.id);
        yield* fixture.world.verbs.human.send({
          to: { ref: lead.thread.id },
          body: "One more thing.",
        });
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(3);
        expect((yield* fixture.regent.show("lead")).settledAt).toBeNull();
        expect(yield* listed(fixture, false)).toContain("lead");
        expect(fixture.world.hooks.runs.map((run) => run.payload.event)).toEqual([
          "post-unsettle",
          "post-unsettle",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("the user's attach unsettles a Thread; an agent's attach and a peek do not", () =>
    Effect.gen(function* () {
      const fixture = yield* setupFamily();
      const {
        parent,
        child,
        attachRunning,
        world: { regent, client, layout },
      } = fixture;
      const { wrapper, tui } = yield* attachRunning(parent.id);
      expect((yield* settle(fixture.world)(child.id)).outcome).toBe("settled");

      // A peek reads only.
      const events = yield* Queue.unbounded<PeekEvent>();
      yield* regent.peek(child.id).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      yield* Queue.take(events);
      yield* fixture.world.drain();
      expect((yield* regent.show(child.id)).settledAt).not.toBeNull();

      // The attached parent's agent opens its child beside itself.
      const asAgent = Verbs.make(
        {
          kind: "agent",
          threadId: parent.id,
          credentials: () => ({
            threadId: parent.id,
            token: wrapper.env.REGENT_TOKEN,
            session: tui.args[1]!,
          }),
        },
        () => Effect.succeed(client),
      );
      const before = layout.opens.length;
      yield* asAgent.attach({ thread: { ref: child.id } });
      yield* layout.opened(before + 1);
      expect((yield* regent.show(child.id)).settledAt).not.toBeNull();

      // The user's own attach makes it theirs, and puts it back in play.
      yield* fixture.world.verbs.human.attach({ thread: { ref: child.id } });
      expect((yield* regent.show(child.id)).settledAt).toBeNull();
    }).pipe(Effect.scoped),
  );

  // #526: the user typing in an attached pi TUI reports their input, then the turn it starts.
  it.effect(
    "a prompt the user types in its pi TUI unsettles it once; a delivered one does not",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach({ config: '[hooks]\npost-unsettle = ["unsettled"]' });
        const {
          world: { regent, verbs, drain },
        } = fixture;
        const { thread } = yield* fixture.idleThread;
        const { pi } = yield* fixture.attachRunning(thread.id);
        const unsettles = () =>
          fixture.world.hooks.runs.filter((run) => run.payload.event === "post-unsettle");
        // The user's attach of a Thread in play unsettles nothing.
        yield* drain();
        expect(unsettles()).toEqual([]);
        yield* settle(fixture.world)(thread.id);

        yield* pi.humanTypes;
        yield* drain();
        expect(yield* regent.show(thread.id)).toMatchObject({
          settledAt: null,
          turnState: "working",
        });
        expect(unsettles()).toHaveLength(1);
        yield* pi.settles();
        yield* drain();

        // A Message's delivery starts the next turn: only the delivery unsettles it.
        yield* settle(fixture.world)(thread.id);
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Later." });
        yield* pi.received(1);
        yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
        yield* drain();
        expect(yield* regent.show(thread.id)).toMatchObject({
          settledAt: null,
          turnState: "working",
        });
        expect(unsettles()).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.effect("regent unsettle puts a Thread back, and changes nothing on one in play", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { thread } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "advisor",
      });
      yield* settle(fixture.world)(thread.id);
      const unsettle = fixture.world.verbs.human
        .unsettle({ thread: { ref: thread.id } })
        .pipe(Effect.map(({ unsettled }) => unsettled));
      expect(yield* unsettle).toMatchObject({ outcome: "unsettled", thread: { settledAt: null } });
      expect(yield* listed(fixture, false)).toEqual(["advisor"]);
      expect(yield* unsettle).toMatchObject({ outcome: "not-settled" });
    }).pipe(Effect.scoped),
  );
});

describe("the settle hooks", () => {
  it.effect("post-settle and post-unsettle run once per change, and a replay finds it done", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: [
          "[hooks]",
          'post-create = ["settle-it"]',
          'post-settle = ["settled"]',
          'post-unsettle = ["unsettled"]',
        ].join("\n"),
      });
      const outcomes: Array<string> = [];
      fixture.world.hooks.play((run) =>
        run.payload.event !== "post-create"
          ? Effect.succeed(OK)
          : Effect.scoped(
              Effect.gen(function* () {
                // The hook's `regent settle --if-idle`, run twice as a replay would.
                const client = yield* connect(fixture.world.socketPath, {
                  hook: { credential: run.credential },
                });
                for (const _ of [1, 2]) {
                  const result = yield* client.dispatch(
                    ThreadSettle,
                    { ifIdle: true },
                    { threadId: run.payload.thread!.id },
                  );
                  outcomes.push(result.outcome);
                }
                return OK;
              }),
            ).pipe(Effect.orDie),
      );
      const { thread } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "advisor",
      });
      yield* fixture.world.drain();
      expect(outcomes).toEqual(["settled", "already-settled"]);
      const events = () => fixture.world.hooks.runs.map((run) => run.payload.event);
      expect(events()).toEqual(["post-create", "post-settle"]);
      const settled = fixture.world.hooks.runs[1]!.payload;
      expect(settled.thread?.id).toBe(thread.id);
      expect((settled.thread as { readonly settledAt?: unknown }).settledAt).not.toBeNull();

      for (const _ of [1, 2]) yield* fixture.world.dispatch("thread.unsettle", {}, thread.id);
      yield* fixture.world.drain();
      expect(events()).toEqual(["post-create", "post-settle", "post-unsettle"]);
    }).pipe(Effect.scoped),
  );
});

describe("regent unarchive", () => {
  it.effect("puts a settled Thread back in play, and runs post-unsettle once", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: '[hooks]\npost-unsettle = ["unsettled"]' });
      const create = (name: string) =>
        fixture.world.verbs.human
          .create({ where: { project: "alpha" }, name })
          .pipe(Effect.map(({ thread }) => thread));
      const postUnsettleRuns = () =>
        fixture.world.hooks.runs.filter((run) => run.payload.event === "post-unsettle");
      const advisor = yield* create("advisor");
      yield* settle(fixture.world)(advisor.id);
      yield* fixture.world.regent.archive(advisor.id);
      yield* fixture.world.drain();

      const { unarchived } = yield* fixture.world.verbs.human.unarchive({
        thread: { ref: advisor.id },
      });
      expect(unarchived).toMatchObject({ outcome: "unarchived", thread: { settledAt: null } });
      yield* fixture.world.drain();
      expect(yield* listed(fixture, false)).toEqual(["advisor"]);
      expect(yield* fixture.regent.show("advisor")).toMatchObject({
        archivedAt: null,
        settledAt: null,
      });
      expect(postUnsettleRuns().map((run) => run.payload.thread?.id)).toEqual([advisor.id]);

      // A Thread in play when it was archived comes back without an unsettle.
      const scout = yield* create("scout");
      yield* fixture.world.regent.archive(scout.id);
      yield* fixture.world.verbs.human.unarchive({ thread: { ref: scout.id } });
      yield* fixture.world.drain();
      expect(yield* listed(fixture, false)).toEqual(["advisor", "scout"]);
      expect(postUnsettleRuns()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("a hook's wake", () => {
  it.effect("unsettles as the hook, so post-unsettle runs at the hook's depth", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks]\npost-settle = ["nudge"]\npost-unsettle = ["seen"]',
      });
      const advisor = yield* agent(fixture, "advisor");
      fixture.world.hooks.play((run) =>
        run.payload.event !== "post-settle"
          ? Effect.succeed(OK)
          : Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(fixture.world.socketPath, {
                  hook: { credential: run.credential },
                });
                yield* client.dispatch(
                  MessageSend,
                  { body: "Check the build.", deliveryMode: "queue" },
                  { threadId: run.payload.thread!.id },
                );
                return OK;
              }),
            ).pipe(Effect.orDie),
      );
      yield* settle(fixture.world)(advisor.thread.id);
      yield* fixture.world.drain();
      expect(advisor.process.prompts).toHaveLength(2);
      expect((yield* fixture.regent.show("advisor")).settledAt).toBeNull();
      expect(fixture.world.hooks.runs.map((run) => [run.payload.event, run.payload.depth])).toEqual(
        [
          ["post-settle", 0],
          ["post-unsettle", 1],
        ],
      );
    }).pipe(Effect.scoped),
  );
});

describe("the CLI", () => {
  it.effect("list hides settled Threads and counts them; settle --if-idle exits 2 when busy", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { run } = makeCli(fixture.world);
      const cli = (...args: ReadonlyArray<string>) => run(args, { cwd: fixture.alpha });
      const { lead, kid } = yield* leadAndKid(fixture);

      const settled = yield* cli("settle", "kid");
      expect(settled).toMatchObject({
        code: 0,
        stdout: `Settled alpha/kid (${kid.id}). \`regent list\` leaves it out until a Message wakes it or you unsettle it.\n`,
      });
      expect((yield* cli("settle", "kid")).stdout).toBe(
        `alpha/kid (${kid.id}) is already settled. Nothing changed.\n`,
      );

      const list = (yield* cli("list")).stdout;
      expect(list).not.toMatch(/^kid /m);
      expect(list).toMatch(/^lead /m);
      expect(list.trimEnd().split("\n").at(-1)).toBe(
        "1 settled Thread hidden; --settled lists it.",
      );
      const all = (yield* cli("list", "--settled")).stdout;
      expect(all).toMatch(/^kid\s+alpha\s+pi\s+settled\s/m);
      expect(all).not.toContain("hidden");
      const json = JSON.parse((yield* cli("list", "--json")).stdout);
      expect(json.settledHidden).toBe(1);
      expect(
        json.threads.map((thread: { readonly settledAt: unknown }) => thread.settledAt),
      ).toEqual([null]);
      const descendants = (yield* cli("list", "--descendants-of", "lead")).stdout;
      expect(descendants).toContain("No Threads");
      expect(descendants).toContain("1 settled Thread hidden");
      expect((yield* cli("show", "kid")).stdout).toMatch(/^Thread alpha\/kid \(settled\)\n/);
      expect((yield* cli("show", "kid")).stdout).toMatch(/^ {2}settled {10}\d{4}-/m);

      expect((yield* cli("unsettle", "kid")).stdout).toBe(`Unsettled alpha/kid (${kid.id}).\n`);
      expect((yield* cli("unsettle", "kid")).stdout).toBe(
        `alpha/kid (${kid.id}) is not settled. Nothing changed.\n`,
      );

      // A Message makes lead busy: --if-idle says why and exits 2, and plain settle fails.
      yield* fixture.world.verbs.human.send({
        to: { ref: lead.thread.id },
        body: "One more thing.",
      });
      yield* fixture.world.drain();
      yield* lead.process.startTurn;
      yield* lead.process.handled;
      yield* fixture.world.drain();
      expect(yield* cli("settle", "--if-idle", "lead")).toMatchObject({
        code: 2,
        stdout: `Left alpha/lead (${lead.thread.id}) in play: it has work outstanding.\n  alpha/lead is mid-turn.\n`,
      });
      expect(yield* cli("settle", "lead")).toMatchObject({
        code: 1,
        stderr:
          "regent: alpha/lead has work outstanding, so it was not settled. alpha/lead is mid-turn.\n",
      });
    }).pipe(Effect.scoped),
  );
});
