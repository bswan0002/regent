/**
 * A create with several targets, sent as one batch (#146), and the `each` wake policy, driven
 * over the daemon socket as the CLI and the adapters drive it, with fake pi drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { startedBatch, type CreateFixture, piTurn, setupCreate, single } from "./createFixture.ts";

/** A pi parent with a live process and adapter. */
const piParent = (fixture: CreateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.world.verbs.human.create({
      where: { project: "alpha" },
      name: name,
    })).thread;
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    return { thread, process, link };
  });

/** Field `key` of a tool reply's `key: value` lines, the first one or every one. */
const field = (text: string, key: string) => fields(text, key)[0];
const fields = (text: string, key: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(- )?/, ""))
    .filter((line) => line.startsWith(`${key}: `))
    .map((line) => line.slice(key.length + 2));

/** A child's fake pi process once its Request reached it. */
const childProcess = (fixture: CreateFixture, name: string) =>
  Effect.gen(function* () {
    const child = yield* fixture.regent.show(name);
    const process = yield* fixture.world.processOf(fixture.world.pi, child.id);
    yield* fixture.world.drain();
    expect(process.prompts).toHaveLength(1);
    return process;
  });

const ROLES = {
  reviewer: 'description = "Reviews."\n',
  scout: 'description = "Scouts."\n',
};

describe("a create with several targets", () => {
  it.effect("creates one child per target, with the call's fields as defaults", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ roles: ROLES });
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.create({
        role: "reviewer",
        overrides: { model: "openai-codex/gpt-6.2-mini" },
        targets: [
          { task: "Review the parser." },
          { task: "Map the repo.", role: "scout", name: "mapper" },
          { task: "Review the lexer.", overrides: { model: "openai-codex/gpt-6.2-nano" } },
        ],
        wake: "each",
        client_request_id: "b-1",
      });
      expect(reply.text).not.toBe("");
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "status")).toBe("started");
      expect(field(reply.text, "batch_id")).toMatch(/^batch-/);
      expect(field(reply.text, "wake")).toBe("each");
      expect(fields(reply.text, "thread")).toEqual(["reviewer-1", "mapper", "reviewer-2"]);
      expect(field(reply.text, "next")).toBe(
        "Each of their Replies will wake you. Do not poll or wait. Continue other work, and end your turn when none is left.",
      );
      const requestIds = fields(reply.text, "request_id");
      expect(new Set(requestIds).size).toBe(3);

      expect(yield* fixture.regent.show("reviewer-1")).toMatchObject({
        role: "reviewer",
        model: "openai-codex/gpt-6.2-mini",
        parent: parent.thread.id,
      });
      expect(yield* fixture.regent.show("mapper")).toMatchObject({ role: "scout" });
      expect((yield* fixture.regent.show("reviewer-2")).model).toBe("openai-codex/gpt-6.2-nano");
      const tasks = yield* Effect.forEach(["reviewer-1", "mapper", "reviewer-2"], (name) =>
        childProcess(fixture, name).pipe(Effect.map((process) => process.prompts[0]!)),
      );
      expect(tasks[0]).toContain(`(${requestIds[0]})`);
      expect(tasks[0]).toMatch(/Review the parser\.$/);
      expect(tasks[1]).toMatch(/Map the repo\.$/);
      expect(tasks[2]).toMatch(/Review the lexer\.$/);
      const open = yield* fixture.regent.requests();
      expect(open.map((request) => request.id)).toEqual(requestIds);
    }).pipe(Effect.scoped),
  );

  it.effect("merges a target's overrides over the call's, field by field, over the role's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({
        roles: {
          advisor: 'harness = "pi"\nmodel = "m"\neffort = "low"\nattach = true\n',
        },
      });
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.create({
        role: "advisor",
        attach: false,
        overrides: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
        targets: [
          { task: "One." },
          { task: "Two.", overrides: { effort: "high" } },
          { task: "Three.", attach: true, overrides: { model: "claude-sonnet-5-5" } },
        ],
      });
      expect(reply.isError, reply.text).toBe(false);
      const opus = { harness: "claude", model: "claude-opus-5-5" };
      expect(yield* fixture.regent.show("advisor-1")).toMatchObject({
        ...opus,
        effort: "medium",
        attach: null,
      });
      expect(yield* fixture.regent.show("advisor-2")).toMatchObject({
        ...opus,
        effort: "high",
        attach: null,
      });
      const third = yield* fixture.regent.show("advisor-3");
      expect(third).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium" });
      expect(third.attach).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("gives every target the call's task when a target has none of its own", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ roles: ROLES });
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.create({
        task: "Find the slow test.",
        targets: [{ role: "reviewer" }, { role: "scout" }],
      });
      expect(fields(reply.text, "thread")).toEqual(["reviewer-1", "scout-1"]);
      for (const name of ["reviewer-1", "scout-1"]) {
        const process = yield* childProcess(fixture, name);
        expect(process.prompts[0]).toMatch(/Find the slow test\.$/);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a target with no task from either place, naming it, and creates nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const parent = yield* piParent(fixture);
      const refused = yield* parent.link.create({
        targets: [{ task: "One." }, { name: "empty" }],
      });
      expect(refused).toEqual({
        isError: true,
        text: 'targets[1] ("empty") has no task, and the call gives none for every target. Each Thread of a batch needs a task.',
      });
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses two targets with one name, or a name a live Thread has", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const parent = yield* piParent(fixture);
      const twice = yield* parent.link.create({
        task: "Go.",
        targets: [{ name: "twin" }, { name: "solo" }, { name: "twin" }],
      });
      expect(twice).toEqual({
        isError: true,
        text: 'targets[0] ("twin") and targets[2] ("twin") share a name. Give each child its own.',
      });
      const taken = yield* parent.link.create({
        task: "Go.",
        targets: [{ name: "fresh" }, { name: "lead" }],
      });
      expect(taken.isError).toBe(true);
      expect(taken.text).toBe(
        'targets[1] ("lead"): Project "alpha" already has a live Thread named "lead". Pick another name, or rename or archive that Thread first.',
      );
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
    }).pipe(Effect.scoped),
  );

  it.effect("skips a later target's explicit name when it names an earlier default one", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.create({
        task: "Go.",
        targets: [{}, { name: "general-1" }],
      });
      expect(fields(reply.text, "thread")).toEqual(["general-2", "general-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses the whole call when one target fails a check, naming the target", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ roles: ROLES });
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
        overrides: { permissionMode: "acceptEdits" },
      })).thread;
      const process = yield* fixture.world.wake(fixture.world.pi, lead.id);
      const link = yield* fixture.world.linkOf(process);
      const refusals = [
        {
          target: { role: "nobody" },
          text: 'targets[1]: No role named "nobody"',
        },
        {
          target: { role: "reviewer", overrides: { harness: "claude", effort: "off" } },
          text: 'targets[1]: The claude harness takes effort low, medium, high, xhigh, or max, not "off".',
        },
        {
          target: { tsk: "Typo." },
          text: "targets[1] has no field tsk. A target takes task, summary, role, name, branch, isolation, attach, overrides, reply, parent.",
        },
      ];
      for (const { target, text } of refusals) {
        const refused = yield* link.create({ task: "Go.", targets: [{ task: "Fine." }, target] });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain(text);
      }
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
      expect(yield* fixture.regent.requests()).toEqual([]);
      // The human's own batch may override any role field.
      const human = startedBatch(
        yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          task: "Go.",
          targets: [{}, { role: "reviewer", overrides: { model: "claude-haiku-5-5" } }],
          parent: { ref: lead.id },
        }),
      );
      expect(human.children.map((child) => child.thread.name)).toEqual(["general-1", "reviewer-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses under max_child_depth before creating any target", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ config: "max_child_depth = 1\n" });
      const parent = yield* piParent(fixture);
      yield* parent.link.create({ task: "Go.", name: "mid" });
      const midProcess = yield* childProcess(fixture, "mid");
      const refused = yield* (yield* fixture.world.linkOf(midProcess)).create({
        task: "Deeper.",
        targets: [{}, {}],
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("max_child_depth (1)");
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead", "mid"]);
    }).pipe(Effect.scoped),
  );

  it.effect("counts every target toward max_live_children", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ project: "max_live_children = 2" });
      const parent = yield* piParent(fixture);
      yield* parent.link.create({ task: "One." });
      const refused = yield* parent.link.create({ task: "More.", targets: [{}, {}] });
      expect(refused).toEqual({
        isError: true,
        text: "max_live_children (2) refuses this create: you already have 1 live children (general-1), and its 2 targets would make 3. Settle or archive finished children (`regent settle <name>` or `regent archive <name>`) to make room.",
      });
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual([
        "lead",
        "general-1",
      ]);
      // The user's own batch under the same parent is not limited.
      const human = startedBatch(
        yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          task: "More.",
          targets: [{}, {}],
          parent: { ref: parent.thread.id },
        }),
      );
      expect(human.children.map((child) => child.thread.name)).toEqual(["general-2", "general-3"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a list of one target, or one target with wake, is a single create", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const parent = yield* piParent(fixture);
      const listed = yield* parent.link.create({ targets: [{ task: "One.", name: "solo" }] });
      expect(field(listed.text, "batch_id")).toBeUndefined();
      expect(field(listed.text, "thread")).toBe("solo");
      expect(field(listed.text, "next")).toBe(
        "Its Reply will wake you. Do not poll or wait. Continue other work, and end your turn when none is left.",
      );
      const human = single(
        yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          task: "Two.",
          wake: "all",
          parent: { ref: parent.thread.id },
        }),
      );
      expect(human).not.toHaveProperty("batchId");
      expect(human.thread.name).toBe("general-1");
    }).pipe(Effect.scoped),
  );

  it.effect("isolated targets each get their own workspace and branch", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ git: true });
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.create({
        task: "Try it.",
        isolation: "isolated",
        targets: [{}, { isolation: "shared" }, {}],
      });
      expect(reply.isError).toBe(false);
      const workspaces = fields(reply.text, "workspace");
      expect(workspaces[1]).toBe(`${parent.process.spec.cwd} (shared)`);
      expect(workspaces[0]).toContain("isolated, branch ");
      expect(workspaces[2]).toContain("isolated, branch ");
      expect(workspaces[0]).not.toBe(workspaces[2]);
      for (const name of ["general-1", "general-3"]) {
        expect((yield* fixture.regent.show(name)).workspace.state).toBe("ready");
      }
      expect(fields(reply.text, "workspace_note")).toHaveLength(2);
    }).pipe(Effect.scoped),
  );
});

describe("the each wake policy", () => {
  it.effect("each Reply wakes the parent as it comes", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.create({
        targets: [
          { task: "Task A.", name: "a" },
          { task: "Task B.", name: "b" },
        ],
        wake: "each",
      });
      const [first, second] = fields(reply.text, "request_id");
      yield* piTurn(parent.process, "Created.");
      const a = yield* childProcess(fixture, "a");
      const b = yield* childProcess(fixture, "b");

      yield* piTurn(a, "Result A.");
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toBe(
        `[regent: Thread "a" replied to your Request ${first} ("Task A."). Its Reply follows.]\n\nResult A.`,
      );
      yield* piTurn(parent.process, "Noted A.");
      yield* piTurn(b, "Result B.");
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(3);
      expect(parent.process.prompts[2]).toContain(`replied to your Request ${second}`);
      expect(parent.process.prompts[2]).toContain("Result B.");
    }).pipe(Effect.scoped),
  );
});
