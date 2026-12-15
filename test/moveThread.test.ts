/**
 * A Thread's parent after creation (#850): `regent set --parent` and `--no-parent` move a live
 * Thread with everything below it, and `regent unarchive` takes the same flags, so a child whose
 * old parent stays archived can come back. The Thread keeps its session, TUI, inbox, and Requests;
 * Requests already open keep their recipients.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Tests inspect real git checkouts.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { setupAttach } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { type CreateFixture, piTurn, setupCreate, single } from "./createFixture.ts";
import { rejected } from "./harness.ts";

/** An idle Thread in alpha, made by the user, whose creates have no limits. */
const made = (fixture: CreateFixture, name: string, parent?: string) =>
  fixture.world.verbs.human
    .create({
      where: { project: "alpha" },
      name,
      ...(parent === undefined ? {} : { parent: { ref: parent } }),
    })
    .pipe(Effect.map(({ thread }) => thread));

/** A Thread with a live process and adapter, idle after its first turn. */
const agent = (fixture: CreateFixture, name: string, parent?: string) =>
  Effect.gen(function* () {
    const thread = yield* made(fixture, name, parent);
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    yield* fixture.world.drain();
    return { thread, process, link };
  });

const parentOf = (fixture: CreateFixture, ref: string) =>
  fixture.regent.show(ref).pipe(Effect.map((thread) => thread.parent));

const cliIn = (fixture: CreateFixture) => {
  const cli = makeCli(fixture.world);
  return (...args: ReadonlyArray<string>) => cli.run(args, { cwd: fixture.alpha });
};

describe("regent set --parent", () => {
  it.effect("moves a live child to a new lead, so the old lead's archive leaves it alone", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const regent = cliIn(fixture);
      const old = yield* made(fixture, "lead");
      const next = yield* made(fixture, "pi-lead");
      const advisor = yield* agent(fixture, "advisor", old.id);
      const below = yield* made(fixture, "scout", advisor.thread.id);

      const moved = yield* regent("set", "advisor", "--parent", "pi-lead");
      expect(moved).toMatchObject({
        code: 0,
        stderr: "",
        stdout: "alpha:advisor: parent alpha:lead -> alpha:pi-lead.\n",
      });
      const again = yield* regent("set", "advisor", "--parent", "pi-lead");
      expect(again.stdout).toBe("alpha:advisor already has those settings.\n");

      yield* fixture.world.regent.archive(old.id);
      expect(yield* fixture.regent.show("advisor")).toMatchObject({
        parent: next.id,
        archivedAt: null,
      });
      expect(yield* parentOf(fixture, "scout")).toBe(advisor.thread.id);
      // Its process went on through the move and the archive.
      yield* fixture.world.verbs.human.send({ to: { ref: "advisor" }, body: "Still there?" });
      yield* fixture.world.drain();
      expect(advisor.process.prompts.at(-1)).toContain("Still there?");

      // The new lead's archive takes the whole moved subtree.
      const { archived } = yield* fixture.world.verbs.human.archive({ thread: { ref: next.id } });
      expect(archived.archived.map((thread) => thread.id)).toEqual([
        below.id,
        advisor.thread.id,
        next.id,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("--no-parent makes it standalone, and changes other settings in the same command", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const regent = cliIn(fixture);
      const lead = yield* made(fixture, "lead");
      yield* made(fixture, "advisor", lead.id);
      const moved = yield* regent("set", "advisor", "--no-parent", "--effort", "high");
      expect(moved.stdout).toBe(
        "alpha:advisor: effort pi's default -> high.\nalpha:advisor: parent alpha:lead -> none.\n",
      );
      expect(yield* fixture.regent.show("advisor")).toMatchObject({ parent: null, effort: "high" });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps an attached Thread's TUI open", () =>
    Effect.gen(function* () {
      const { idleThread, attachRunning, world } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      const lead = single(
        yield* world.verbs.human.create({ where: { project: "alpha" }, name: "new-lead" }),
      ).thread;
      const before = yield* world.regent.show(thread.id);
      const { set } = yield* world.verbs.human.set({
        thread: { ref: thread.id },
        parent: { ref: lead.id },
      });
      expect(set.thread).toMatchObject({ parent: lead.id, mode: "attached" });
      yield* world.drain();
      expect(yield* world.regent.show(thread.id)).toMatchObject({
        parent: lead.id,
        attach: before.attach,
        session: before.session,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is refused under itself, its descendant, another project, or an archived Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ projects: { beta: "" } });
      const regent = cliIn(fixture);
      const lead = yield* made(fixture, "lead");
      const kid = yield* made(fixture, "kid", lead.id);
      const grandkid = yield* made(fixture, "grandkid", kid.id);
      const gone = yield* made(fixture, "gone");
      yield* fixture.world.regent.archive(gone.id);
      yield* fixture.world.verbs.human.create({ where: { project: "beta" }, name: "other" });
      const refusal = (...args: ReadonlyArray<string>) =>
        Effect.map(regent("set", "lead", ...args), (run) => {
          expect(run.code).not.toBe(0);
          return run.stderr;
        });

      expect(yield* refusal("--parent", "lead")).toContain("cannot be its own parent");
      expect(yield* refusal("--parent", grandkid.id)).toContain(
        "alpha:grandkid is below alpha:lead, so it cannot be its parent",
      );
      expect(yield* refusal("--parent", "beta:other")).toContain(
        'beta:other is in project "beta", and alpha:lead is in project "alpha"',
      );
      expect(yield* refusal("--parent", gone.id)).toContain(
        "alpha:gone is archived, so it cannot be a parent",
      );
      expect(yield* refusal("--parent", "nobody")).toContain('No live Thread named "nobody"');
      expect(yield* refusal("--parent", "human")).toContain("give --no-parent");
      expect(yield* refusal("--parent", "kid", "--no-parent")).toContain("Give one of them");
      expect(yield* parentOf(fixture, "lead")).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("holds an agent's move to the new parent's limits, and the user's to none", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ project: "max_child_depth = 2\nmax_live_children = 1" });
      const { human } = fixture.world.verbs;
      const boss = yield* agent(fixture, "boss");
      const asBoss = fixture.world.verbs.of(boss.process);
      const tree = yield* made(fixture, "tree");
      yield* made(fixture, "leaf", tree.id);
      const top = yield* made(fixture, "top");
      const mid = yield* made(fixture, "mid", top.id);
      const solo = yield* made(fixture, "solo");

      // tree's own child would sit three levels down.
      const deep = yield* rejected(
        asBoss.set({ thread: { ref: "tree" }, parent: { ref: mid.id } }),
      );
      expect(deep.error.message).toContain("max_child_depth (2) refuses this move");
      const full = yield* rejected(
        asBoss.set({ thread: { ref: "solo" }, parent: { ref: top.id } }),
      );
      expect(full.error.message).toContain(
        "max_live_children (1) refuses this move: alpha:top already has 1 live child (mid)",
      );
      yield* asBoss.set({ thread: { ref: "solo" }, parent: { ref: mid.id } });
      expect(yield* parentOf(fixture, "solo")).toBe(mid.id);

      yield* human.set({ thread: { ref: "tree" }, parent: { ref: solo.id } });
      expect(yield* parentOf(fixture, "tree")).toBe(solo.id);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves an open Request's Reply with the parent it was promised to", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const lead = yield* agent(fixture, "lead");
      const next = yield* agent(fixture, "pi-lead");
      expect((yield* lead.link.create({ task: "Advise.", name: "advisor" })).isError).toBe(false);
      yield* fixture.world.drain();
      const advisor = yield* fixture.regent.show("advisor");
      const process = yield* fixture.world.processOf(fixture.world.pi, advisor.id);
      const [request] = yield* fixture.regent.requests();

      yield* fixture.world.verbs.human.set({
        thread: { ref: advisor.id },
        parent: { ref: next.thread.id },
      });
      yield* fixture.world.drain();
      expect(yield* fixture.regent.request(request!.id)).toEqual(request);
      // The notices wake neither parent.
      expect(lead.process.prompts).toHaveLength(1);
      expect(next.process.prompts).toHaveLength(1);

      yield* piTurn(process, "Advice.");
      yield* fixture.world.drain();
      expect(next.process.prompts).toHaveLength(1);
      expect(lead.process.prompts.at(-1)).toContain("Advice.");
      expect(lead.process.prompts.at(-1)).toContain(
        '[regent: The human moved your child "advisor" under "pi-lead", so you are no longer its parent. Open Requests keep their recipients. Nothing is needed from you.]',
      );
      yield* fixture.world.verbs.human.send({ to: { ref: next.thread.id }, body: "Hello." });
      yield* fixture.world.drain();
      expect(next.process.prompts.at(-1)).toContain(
        '[regent: The human moved "advisor" under you from "lead", so you are its parent now. Open Requests keep their recipients. Nothing is needed from you.]',
      );
    }).pipe(Effect.scoped),
  );

  it.effect("sends a later question to the new parent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const lead = yield* made(fixture, "lead");
      const next = yield* made(fixture, "pi-lead");
      const advisor = yield* agent(fixture, "advisor", lead.id);
      yield* fixture.world.verbs.human.set({
        thread: { ref: "advisor" },
        parent: { ref: next.id },
      });
      const asked = yield* advisor.link.ask({ question: "Which one?" });
      expect(asked.isError).toBe(false);
      expect(asked.text).toContain("pi-lead");
    }).pipe(Effect.scoped),
  );
});

describe("a Thread's place among its siblings", () => {
  const order = (fixture: CreateFixture) =>
    fixture.regent.list().pipe(Effect.map((threads) => threads.map((thread) => thread.name)));

  it.effect("starts as creation left it, and --before and --after change it in every client", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const regent = cliIn(fixture);
      const lead = yield* made(fixture, "lead");
      for (const name of ["a", "b", "c"]) yield* made(fixture, name, lead.id);
      expect(yield* order(fixture)).toEqual(["lead", "a", "b", "c"]);

      const moved = yield* regent("set", "c", "--before", "a");
      expect(moved).toMatchObject({
        code: 0,
        stderr: "",
        stdout: "alpha:c: now before alpha:a.\n",
      });
      expect(yield* order(fixture)).toEqual(["lead", "c", "a", "b"]);
      yield* regent("set", "c", "--after", "b");
      expect(yield* order(fixture)).toEqual(["lead", "a", "b", "c"]);
      // It is there already.
      const again = yield* regent("set", "c", "--after", "b");
      expect(again.stdout).toBe("alpha:c already has those settings.\n");

      // A new Thread goes last, whatever the order is.
      yield* regent("set", "c", "--before", "a");
      yield* made(fixture, "d", lead.id);
      expect(yield* order(fixture)).toEqual(["lead", "c", "a", "b", "d"]);
      // A reorder tells nobody.
      expect(yield* fixture.regent.show("lead")).toMatchObject({ parent: null, inboxCount: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect("is last under a new parent, or where the move puts it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { human } = fixture.world.verbs;
      const one = yield* made(fixture, "one");
      const two = yield* made(fixture, "two");
      const x = yield* made(fixture, "x", one.id);
      yield* made(fixture, "y", one.id);
      yield* made(fixture, "p", two.id);
      yield* made(fixture, "q", two.id);
      yield* human.set({ thread: { ref: "x" }, parent: { ref: two.id } });
      expect(yield* order(fixture)).toEqual(["one", "two", "y", "p", "q", "x"]);
      const { set } = yield* human.set({
        thread: { ref: "y" },
        parent: { ref: two.id },
        place: { side: "before", sibling: { ref: "q" } },
      });
      expect(set).toMatchObject({
        moved: { from: { id: one.id }, to: { id: two.id } },
        placed: { side: "before", thread: "alpha:q" },
      });
      const threads = yield* fixture.regent.list();
      expect(
        threads.filter((thread) => thread.parent === two.id).map((thread) => thread.name),
      ).toEqual(["p", "y", "q", "x"]);
      expect(set.thread.position).toBe(threads.find((each) => each.name === "y")?.position);
      // To the project's root, first of all.
      yield* human.set({
        thread: { ref: x.id },
        parent: null,
        place: { side: "before", sibling: { ref: one.id } },
      });
      expect((yield* order(fixture))[0]).toBe("x");
    }).pipe(Effect.scoped),
  );

  it.effect("is refused beside itself, a Thread elsewhere, or after the tree changed", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { human } = fixture.world.verbs;
      const lead = yield* made(fixture, "lead");
      const other = yield* made(fixture, "other");
      yield* made(fixture, "a", lead.id);
      yield* made(fixture, "b", lead.id);
      const gone = yield* made(fixture, "gone", lead.id);
      yield* fixture.world.regent.archive(gone.id);
      const before = yield* fixture.regent.list();
      const refusal = (input: Omit<Parameters<typeof human.set>[0], "thread">) =>
        rejected(human.set({ thread: { ref: "a" }, ...input })).pipe(
          Effect.map(({ error }) => error.message),
        );
      const beside = (ref: string) => ({ side: "after", sibling: { ref } }) as const;
      expect(yield* refusal({ place: beside("a") })).toBe("alpha:a cannot be placed after itself.");
      expect(yield* refusal({ place: beside("other") })).toBe(
        "alpha:other is not a child of alpha:lead, so alpha:a cannot be placed after it there.",
      );
      expect(yield* refusal({ place: beside(gone.id) })).toBe(
        "alpha:gone is archived, so alpha:a cannot be placed after it.",
      );
      // The whole command is refused, so the parent stays too.
      expect(yield* refusal({ parent: { ref: other.id }, place: beside("b") })).toContain(
        "alpha:b is not a child of alpha:other",
      );
      expect(yield* refusal({ parent: null, expectedParent: other.id })).toBe(
        "alpha:a has moved to another parent meanwhile, so it was left there.",
      );
      expect(yield* fixture.regent.list()).toEqual(before);
    }).pipe(Effect.scoped),
  );
});

describe("regent unarchive with a parent flag", () => {
  it.effect("brings an advisor back standalone while its old parent stays archived", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const regent = cliIn(fixture);
      const lead = yield* made(fixture, "lead");
      const advisor = yield* agent(fixture, "advisor", lead.id);
      const { session } = yield* fixture.regent.show(advisor.thread.id);
      yield* fixture.world.regent.archive(lead.id);

      const refused = yield* regent("unarchive", advisor.thread.id);
      expect(refused.stderr).toContain(`regent unarchive ${advisor.thread.id} --no-parent`);

      const back = yield* regent("unarchive", advisor.thread.id, "--no-parent");
      expect(back).toMatchObject({
        code: 0,
        stderr: "",
        stdout: `Unarchived alpha:advisor (${advisor.thread.id}). Its parent was alpha:lead; it has none now.\n`,
      });
      expect(yield* fixture.regent.show("advisor")).toMatchObject({
        id: advisor.thread.id,
        parent: null,
        archivedAt: null,
        session: { current: session.current },
      });
      expect((yield* fixture.regent.show(lead.id)).archivedAt).not.toBeNull();

      // Its next Message resumes its session.
      yield* fixture.world.verbs.human.send({ to: { ref: "advisor" }, body: "Where were we?" });
      yield* fixture.world.drain();
      const resumed = yield* fixture.world.processOf(fixture.world.pi, advisor.thread.id);
      expect(resumed).not.toBe(advisor.process);
      expect(resumed.spec.sessionRef).toBe(session.current);

      // The old lead comes back without it.
      yield* fixture.world.verbs.human.unarchive({ thread: { ref: lead.id } });
      expect(yield* parentOf(fixture, "advisor")).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("--parent brings it back under another Thread, and moves no live one", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { human } = fixture.world.verbs;
      const lead = yield* made(fixture, "lead");
      const advisor = yield* made(fixture, "advisor", lead.id);
      yield* fixture.world.regent.archive(lead.id);
      const next = yield* made(fixture, "pi-lead");

      const archivedSet = yield* rejected(human.set({ thread: { ref: advisor.id }, parent: null }));
      expect(archivedSet.error.message).toContain("regent unarchive");
      yield* human.unarchive({ thread: { ref: advisor.id }, parent: { ref: next.id } });
      expect(yield* parentOf(fixture, "advisor")).toBe(next.id);

      const again = yield* human.unarchive({
        thread: { ref: advisor.id },
        parent: { ref: next.id },
      });
      expect(again.unarchived.outcome).toBe("not-archived");
      const live = yield* rejected(human.unarchive({ thread: { ref: advisor.id }, parent: null }));
      expect(live.error.message).toBe(
        `alpha:advisor is not archived. To move it, run \`regent set ${advisor.id} --no-parent\`.`,
      );
      expect(yield* parentOf(fixture, "advisor")).toBe(next.id);
    }).pipe(Effect.scoped),
  );
});

describe("a moved Thread in its old parent's isolated workspace", () => {
  /** An isolated lead, and an advisor that shares its worktree. */
  const isolatedLead = (fixture: CreateFixture) =>
    Effect.gen(function* () {
      const lead = single(
        yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          name: "lead",
          isolation: "isolated",
        }),
      );
      const advisor = yield* made(fixture, "advisor", lead.thread.id);
      expect(advisor.cwd).toBe(lead.workspace.path);
      return { lead: lead.thread, advisor, path: lead.workspace.path };
    });

  it.effect("keeps that workspace through the old parent's archive, until it is archived", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const { lead, advisor, path } = yield* isolatedLead(fixture);
      yield* fixture.world.verbs.human.set({ thread: { ref: advisor.id }, parent: null });
      yield* fixture.world.regent.archive(lead.id);
      expect(yield* fixture.regent.settled(lead.id)).toMatchObject({
        state: "kept",
        reason: `Kept ${path} because alpha:advisor still works in it.`,
      });
      const refused = yield* rejected(fixture.regent.removeWorkspace(lead.id, true));
      expect(refused.error.message).toBe(
        `alpha:advisor still works in ${path}. Archive first what works there, then remove the workspace.`,
      );
      expect(NodeFS.existsSync(path)).toBe(true);

      yield* fixture.world.regent.archive(advisor.id);
      yield* fixture.regent.removeWorkspace(lead.id);
      expect(yield* fixture.regent.settled(lead.id)).toMatchObject({ state: "removed" });
    }).pipe(Effect.scoped),
  );

  it.effect("still has that workspace's pull requests, not its new parent's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const { human } = fixture.world.verbs;
      const { lead, advisor } = yield* isolatedLead(fixture);
      const next = single(
        yield* human.create({ where: { project: "alpha" }, name: "next", isolation: "isolated" }),
      ).thread;
      yield* human.set({ thread: { ref: advisor.id }, parent: { ref: next.id } });
      const { workspaces } = yield* fixture.world.dispatch("pull-requests.refresh", {}, advisor.id);
      expect(workspaces).toEqual([{ threadId: lead.id, name: "lead" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("says whose workspace to bring back when it is gone", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const { human } = fixture.world.verbs;
      const { lead, advisor, path } = yield* isolatedLead(fixture);
      yield* fixture.world.regent.archive(lead.id);
      expect(yield* fixture.regent.settled(lead.id)).toMatchObject({ state: "removed" });

      const standalone = { thread: { ref: advisor.id }, parent: null };
      const gone = yield* rejected(human.unarchive(standalone));
      expect(gone.error.message).toBe(
        `alpha:advisor worked in alpha:lead's workspace ${path}, which is gone. Unarchive alpha:lead first (\`regent unarchive ${lead.id}\`), which makes it again, then unarchive alpha:advisor. With alpha:advisor in it, the workspace stays when you archive alpha:lead again.`,
      );
      expect((yield* fixture.regent.show(advisor.id)).archivedAt).not.toBeNull();
      yield* human.unarchive({ thread: { ref: lead.id } });
      yield* human.unarchive(standalone);
      yield* fixture.world.regent.archive(lead.id);
      expect(yield* fixture.regent.settled(lead.id)).toMatchObject({ state: "kept" });
      expect(yield* fixture.regent.show("advisor")).toMatchObject({
        parent: null,
        archivedAt: null,
      });
      expect(NodeFS.existsSync(path)).toBe(true);
    }).pipe(Effect.scoped),
  );
});
