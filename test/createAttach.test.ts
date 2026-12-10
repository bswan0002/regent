/**
 * A create that attaches (#830): its Thread is born in its TUI, its task held as a Request until
 * the attach is recorded, so the TUI, not a headless process, runs its first turn and its Reply
 * comes from that turn's end. Covers the role's `attach`, `reply = []`, a batch, and an isolated
 * workspace still being made.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Makes the project's git repository.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { createPayload, ThreadCreate } from "../src/threads/operations.ts";
import { setupAttach } from "./attachFixture.ts";
import { field, initRepo, single } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";
import { heldWorkspace } from "./heldWorkspace.ts";

type Fixture = Effect.Success<ReturnType<typeof setupAttach>>;

/**
 * Plays the layout's `opens`-th open: the wrapper claims the attach, its pi TUI starts with
 * regent's extension, and the extension is pushed the held Request.
 */
const tuiOf = (fixture: Fixture, opens: number) =>
  Effect.gen(function* () {
    const { world, wrapperFor, loadExtension } = fixture;
    yield* world.layout.opened(opens);
    const wrapper = wrapperFor(world.layout.opens[opens - 1]!.request);
    const tui = yield* wrapper.ready();
    yield* wrapper.started;
    const pi = loadExtension(wrapper.env, tui.args[1]!);
    yield* pi.emit("session_start", { reason: "startup" });
    yield* pi.received(1);
    return { wrapper, pi };
  });

/** One Request, as `regent requests <id>` shows it. */
const requestOf = (fixture: Fixture, requestId: string) =>
  fixture.world.query("request.get", { requestId }).pipe(
    Effect.map((view) => {
      if ("requests" in view) throw new Error(`${requestId} is a batch`);
      return view;
    }),
  );

/** The human's inbox. */
const inboxOf = (fixture: Fixture) =>
  fixture.world.query("human.inbox", { all: true }).pipe(Effect.map((list) => list.messages));

/** The TUI's pi runs the Request it was pushed, and settles with "Done.". */
const runsRequest = (pi: Effect.Success<ReturnType<typeof tuiOf>>["pi"]) =>
  Effect.gen(function* () {
    yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
    yield* pi.settles();
  });

describe("a create that attaches", () => {
  it.effect("is born in its TUI with its Request, and its first turn's end is the Reply", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { world, fake } = fixture;
      const created = yield* world.verbs.human.create({
        where: { project: "alpha" },
        name: "kid",
        task: "Do it.",
        attach: true,
        attachAsk: { origin: "block:origin" },
      });
      expect(created.attached).toMatchObject({ outcome: "attaching" });
      const { pi } = yield* tuiOf(fixture, 1);
      expect(pi.sent).toHaveLength(1);
      expect(pi.sent[0]!.content).toContain(
        `[regent: the human sent you this Request (${created.requestId}).`,
      );
      expect(pi.sent[0]!.content).toContain("Do it.");

      yield* runsRequest(pi);
      yield* world.drain();
      // No headless process ran: the TUI did the turn.
      expect(fake.processes).toHaveLength(0);
      expect(yield* requestOf(fixture, created.requestId!)).toMatchObject({
        state: "replied",
        outcome: "Done.",
        recipients: ["human"],
      });
      // With no parent, the Reply goes to the human's inbox, attached or not.
      const inbox = yield* inboxOf(fixture);
      expect(inbox).toHaveLength(1);
      expect(inbox[0]).toMatchObject({ from: "alpha:kid", body: expect.stringContaining("Done.") });
    }).pipe(Effect.scoped),
  );

  it.effect("with reply [], is told of no Reply, and its turn's end wakes and raises nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { world } = fixture;
      const created = yield* world.verbs.human.create({
        where: { project: "alpha" },
        name: "quiet",
        task: "Look around.",
        reply: [],
        attach: true,
      });
      const { pi } = yield* tuiOf(fixture, 1);
      expect(pi.sent[0]!.content).toContain(
        `sent you this Request (${created.requestId}). Do the task.]`,
      );
      expect(pi.sent[0]!.content).not.toContain("Reply");

      yield* runsRequest(pi);
      yield* world.drain();
      expect(yield* requestOf(fixture, created.requestId!)).toMatchObject({
        state: "replied",
        outcome: "Done.",
        recipients: [],
      });
      expect(yield* inboxOf(fixture)).toHaveLength(0);
      expect(yield* world.regent.attention(true)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "from a role with attach and reply [], gives an agent an attached child in one call",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach({
          projectToml:
            '[roles.advisor]\ndescription = "Advises."\nattach = true\nreply = []\noverridable = []\n',
        });
        const { world, idleThread } = fixture;
        const { thread: lead, process } = yield* idleThread;
        const link = yield* world.linkOf(process);
        const reply = yield* link.create({ task: "Watch the build.", role: "advisor" });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "attach")).toBeDefined();
        const advisor = yield* world.regent.show("advisor-1");
        expect(advisor).toMatchObject({ parent: lead.id, creator: lead.id });

        const { pi } = yield* tuiOf(fixture, 1);
        expect(pi.sent[0]!.content).toContain("Watch the build.");
        yield* runsRequest(pi);
        yield* world.drain();
        expect((yield* world.regent.show(advisor.id)).mode).toBe("attached");
        // Its Reply goes to nobody: the lead is not woken.
        expect(process.prompts).toHaveLength(1);
        expect(yield* world.regent.attention(true)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("with several targets, attaches each, and each is born with its own Request", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { world, fake } = fixture;
      const created = yield* world.verbs.human.create({
        where: { project: "alpha" },
        targets: [
          { task: "One.", name: "one" },
          { task: "Two.", name: "two" },
        ],
        attach: true,
      });
      expect("children" in created).toBe(true);
      const first = yield* tuiOf(fixture, 1);
      const second = yield* tuiOf(fixture, 2);
      const tasks = [first.pi.sent[0]!.content, second.pi.sent[0]!.content].map((content) =>
        content.split("\n").at(-1),
      );
      expect(tasks.sort()).toEqual(["One.", "Two."]);
      expect(fake.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for an isolated workspace still being made, then is born there", () =>
    Effect.gen(function* () {
      const root = yield* tempStateDir;
      initRepo(NodePath.join(root, "alpha"));
      const held = yield* heldWorkspace;
      const fixture = yield* setupAttach({ root, projectKeys: held.projectToml });
      const { world, fake } = fixture;
      held.hold();
      const creating = yield* world.verbs.human
        .create({
          where: { project: "alpha" },
          name: "apart",
          task: "Work apart.",
          isolation: "isolated",
          attach: true,
        })
        .pipe(Effect.forkScoped);
      yield* held.started;
      // The workspace script holds its effect; the attach is recorded and waits for it.
      yield* world.drain({ held: 1 });
      expect((yield* world.regent.show("alpha:apart")).attach).not.toBeNull();
      expect(fake.processes).toHaveLength(0);
      held.release();
      const created = single(yield* Fiber.join(creating));
      expect(created.workspace).toMatchObject({ isolation: "isolated", state: "ready" });

      const { pi } = yield* tuiOf(fixture, 1);
      expect(pi.sent[0]!.content).toContain("Work apart.");
      const opened = world.layout.opens[0]!.request;
      expect(opened.thread.id).toBe(created.thread.id);
      expect((yield* world.regent.show(created.thread.id)).cwd).toBe(created.workspace.path);
      yield* world.drain();
      expect(fake.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("holds its Request for the attach when the workspace is ready first (#833)", () =>
    Effect.gen(function* () {
      const root = yield* tempStateDir;
      initRepo(NodePath.join(root, "alpha"));
      const held = yield* heldWorkspace;
      const fixture = yield* setupAttach({ root, projectKeys: held.projectToml });
      const { world, fake } = fixture;
      // The create alone, as `regent create --attach` dispatches it before its attach.
      const { result } = yield* world.client.dispatchReply(
        ThreadCreate,
        createPayload({
          where: { project: "alpha" },
          name: "quick",
          task: "Work apart.",
          isolation: "isolated",
          attach: true,
        }),
      );
      const created = single(result);
      // The workspace is made before the attach is recorded: nothing starts headless.
      yield* world.drain();
      expect((yield* world.regent.show(created.thread.id)).workspace).toMatchObject({
        state: "ready",
      });
      expect(fake.processes).toHaveLength(0);
      expect(world.layout.opens).toHaveLength(0);

      yield* world.verbs.human.attach({ thread: { ref: created.thread.id } });
      const { pi } = yield* tuiOf(fixture, 1);
      expect(pi.sent[0]!.content).toContain("Work apart.");
      yield* runsRequest(pi);
      yield* world.drain();
      expect(fake.processes).toHaveLength(0);
      expect(yield* requestOf(fixture, created.requestId!)).toMatchObject({ state: "replied" });
    }).pipe(Effect.scoped),
  );

  it.effect("with a layout, leaves headless a target whose own attach is false (#833)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { world } = fixture;
      const created = yield* world.verbs.human.create({
        where: { project: "alpha" },
        targets: [
          { task: "One.", name: "one" },
          { task: "Two.", name: "two", attach: false },
        ],
        attach: true,
        attachAsk: { layout: "float" },
      });
      if (!("children" in created)) throw new Error("expected a batch");
      const [one, two] = created.children;
      expect(one && "attached" in one && one.attached).toBeTruthy();
      expect(two && !("failed" in two) && two.attached).toBeUndefined();
      const { pi } = yield* tuiOf(fixture, 1);
      expect(pi.sent[0]!.content).toContain("One.");
      expect(world.layout.opens[0]!.layout).toBe("float");
    }).pipe(Effect.scoped),
  );
});
