/**
 * A Delegate with several targets, sent as one Batch (#146), and the `each` Wake policy, driven
 * over the Daemon socket as the CLI and the Adapters drive it, with fake pi Drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  startedBatch,
  type DelegateFixture,
  piTurn,
  setupDelegate,
  single,
} from "./delegateFixture.ts";

/** A pi Parent with a live process and Adapter. */
const piParent = (fixture: DelegateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: name }))
      .thread;
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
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

/** A Child's fake pi process once its Request reached it. */
const childProcess = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const child = yield* fixture.regent.show(name);
    const process = yield* fixture.processOf(fixture.pi, child.id);
    yield* fixture.drain();
    expect(process.prompts).toHaveLength(1);
    return process;
  });

const ROLES = {
  reviewer: 'description = "Reviews."\noverridable = ["model"]\n',
  scout: 'description = "Scouts."\noverridable = ["model"]\n',
};

describe("a Delegate with several targets", () => {
  it.effect("creates one Child per target, with the call's fields as defaults", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ roles: ROLES });
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.delegate({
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
        "Each of their Replies will Wake you. Do not poll or wait. Continue other work, and end your turn when none is left.",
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

  it.effect("gives every target the call's task when a target has none of its own", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ roles: ROLES });
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.delegate({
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
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const refused = yield* parent.link.delegate({
        targets: [{ task: "One." }, { name: "empty" }],
      });
      expect(refused).toEqual({
        isError: true,
        text: 'targets[1] ("empty") has no task, and the call gives none for every target.',
      });
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses two targets with one name, or a name a live Thread has", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const twice = yield* parent.link.delegate({
        task: "Go.",
        targets: [{ name: "twin" }, { name: "solo" }, { name: "twin" }],
      });
      expect(twice).toEqual({
        isError: true,
        text: 'targets[0] ("twin") and targets[2] ("twin") share a name. Give each Child its own.',
      });
      const taken = yield* parent.link.delegate({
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
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.delegate({
        task: "Go.",
        targets: [{}, { name: "general-1" }],
      });
      expect(fields(reply.text, "thread")).toEqual(["general-2", "general-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses the whole call when one target fails a check, naming the target", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ roles: ROLES });
      const lead = (yield* fixture.verbs.ben.create({
        where: { project: "alpha" },
        name: "lead",
        permissionMode: "acceptEdits",
      })).thread;
      const process = yield* fixture.wake(fixture.pi, lead.id);
      const link = yield* fixture.linkOf(process);
      const refusals = [
        {
          target: { role: "nobody" },
          text: 'targets[1]: No Role named "nobody"',
        },
        {
          target: { role: "reviewer", overrides: { harness: "claude" } },
          text: 'targets[1]: Role "reviewer" does not let an agent override harness. It allows: model.',
        },
        {
          target: { name: "wide", overrides: { permission_mode: "auto" } },
          text: 'targets[1] ("wide"): ',
          also: "auto",
        },
        {
          target: { tsk: "Typo." },
          text: "targets[1] has no field tsk. A target takes task, role, name, isolation, overrides.",
        },
      ];
      for (const { target, text, also } of refusals) {
        const refused = yield* link.delegate({ task: "Go.", targets: [{ task: "Fine." }, target] });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain(text);
        if (also !== undefined) expect(refused.text).toContain(also);
      }
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
      expect(yield* fixture.regent.requests()).toEqual([]);
      // The human's own Batch may override any Role field.
      const ben = startedBatch(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Go.",
          targets: [{}, { role: "reviewer", overrides: { model: "claude-haiku-5-5" } }],
          parent: { ref: lead.id },
        })).delegated,
      );
      expect(ben.children.map((child) => child.thread.name)).toEqual(["general-1", "reviewer-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses under max_delegate_depth before creating any target", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "max_delegate_depth = 1\n" });
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "Go.", name: "mid" });
      const midProcess = yield* childProcess(fixture, "mid");
      const refused = yield* (yield* fixture.linkOf(midProcess)).delegate({
        task: "Deeper.",
        targets: [{}, {}],
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("max_delegate_depth (1)");
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead", "mid"]);
    }).pipe(Effect.scoped),
  );

  it.effect("counts every target toward max_live_children", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ project: "max_live_children = 2" });
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "One." });
      const refused = yield* parent.link.delegate({ task: "More.", targets: [{}, {}] });
      expect(refused).toEqual({
        isError: true,
        text: "max_live_children (2) refuses this Delegate: you already have 1 live Children (general-1), and its 2 targets would make 3. Archive finished Children (`regent archive <name>`) to make room.",
      });
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual([
        "lead",
        "general-1",
      ]);
      // Ben's own Batch under the same Parent is not limited.
      const ben = startedBatch(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "More.",
          targets: [{}, {}],
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      expect(ben.children.map((child) => child.thread.name)).toEqual(["general-2", "general-3"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a retried call with the same client request id creates nothing new", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const call = { task: "Once.", targets: [{}, {}], client_request_id: "b-1" };
      const first = yield* parent.link.delegate(call);
      const second = yield* parent.link.delegate(call);
      expect(second).toEqual(first);
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual([
        "lead",
        "general-1",
        "general-2",
      ]);
      expect(yield* fixture.regent.requests()).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("a list of one target, or one target with wake, is a single Delegate", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const listed = yield* parent.link.delegate({ targets: [{ task: "One.", name: "solo" }] });
      expect(field(listed.text, "batch_id")).toBeUndefined();
      expect(field(listed.text, "thread")).toBe("solo");
      expect(field(listed.text, "next")).toBe(
        "Its Reply will Wake you. Do not poll or wait. Continue other work, and end your turn when none is left.",
      );
      const ben = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Two.",
          wake: "all",
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      expect(ben).not.toHaveProperty("batchId");
      expect(ben.thread.name).toBe("general-1");
    }).pipe(Effect.scoped),
  );

  it.effect("isolated targets each get their own Workspace and branch", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true });
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.delegate({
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

describe("the each Wake policy", () => {
  it.effect("each Reply Wakes the Parent as it comes", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const reply = yield* parent.link.delegate({
        targets: [
          { task: "Task A.", name: "a" },
          { task: "Task B.", name: "b" },
        ],
        wake: "each",
      });
      const [first, second] = fields(reply.text, "request_id");
      yield* piTurn(parent.process, "Delegated.");
      const a = yield* childProcess(fixture, "a");
      const b = yield* childProcess(fixture, "b");

      yield* piTurn(a, "Result A.");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toBe(
        `[regent: Thread "a" replied to your Request ${first} ("Task A."). Its Reply follows.]\n\nResult A.`,
      );
      yield* piTurn(parent.process, "Noted A.");
      yield* piTurn(b, "Result B.");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(3);
      expect(parent.process.prompts[2]).toContain(`replied to your Request ${second}`);
      expect(parent.process.prompts[2]).toContain("Result B.");
    }).pipe(Effect.scoped),
  );

  it.effect("Replies that arrive together are delivered together", () =>
    Effect.gen(function* () {
      // Each steer is read at once and then waits for `releaseSteer`, so a steer holds the
      // Parent's effects back until the test lets it go.
      const fixture = yield* setupDelegate({ pi: { echoSteersEarly: true } });
      const parent = yield* piParent(fixture);
      yield* parent.process.startTurn;
      yield* parent.process.handled;
      yield* parent.link.delegate({
        targets: [
          { task: "Task A.", name: "a" },
          { task: "Task B.", name: "b" },
        ],
        wake: "each",
      });
      const a = yield* childProcess(fixture, "a");
      const b = yield* childProcess(fixture, "b");
      yield* fixture.verbs.ben.send({
        to: { ref: parent.thread.id },
        body: "Keep going.",
        mode: "steer",
      });
      yield* parent.process.steered(1);

      yield* piTurn(a, "Result A.");
      yield* piTurn(b, "Result B.");
      yield* fixture.drain({ held: 1 });
      expect(
        (yield* fixture.regent.show(parent.thread.id)).recentMessages.filter(
          (m) => m.senderThreadId !== null,
        ),
      ).toHaveLength(2);
      expect(parent.process.steers).toHaveLength(1);
      yield* parent.process.releaseSteer;
      yield* parent.process.steered(2);
      yield* parent.process.releaseSteer;
      // No third steer: both Replies went out in the second.
      yield* fixture.drain();
      expect(parent.process.steers).toHaveLength(2);
      const steered = parent.process.steers[1]!.text;
      expect(steered).toContain("2 Messages arrived");
      expect(steered).toContain("Result A.");
      expect(steered).toContain("Result B.");
    }).pipe(Effect.scoped),
  );

  it.effect("the human's Batch gives one message-to-ben item per ending", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const result = startedBatch(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          targets: [{ task: "Task A." }, { task: "Task B." }],
          wake: "each",
        })).delegated,
      );
      expect(result).toMatchObject({ status: "started", wake: "each" });
      expect(result.batchId).toMatch(/^batch-/);
      const [a, b] = result.children;
      expect(a!.thread).toMatchObject({ parent: null, creator: "ben" });
      for (const child of [a!, b!]) {
        const process = yield* childProcess(fixture, child.thread.name);
        yield* piTurn(process, `Done: ${child.thread.name}.`);
      }
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      const summaries = items
        .filter((item) => item.kind === "message-to-ben")
        .map((item) => item.summary);
      expect(summaries).toHaveLength(2);
      expect(summaries).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`replied to your Request ${a!.requestId}`),
          expect.stringContaining(`replied to your Request ${b!.requestId}`),
        ]),
      );
    }).pipe(Effect.scoped),
  );
});
