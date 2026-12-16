/**
 * The quiet notice (#227, spec #225 part 2): when an agent's create names another Thread as
 * parent, the parent gets a plain Message naming the child, its creator, and its task. It never
 * wakes the parent and spends no Wake budget: it waits in the inbox and arrives with the next
 * prompt regent delivers, or with any turn of a Claude Thread (the UserPromptSubmit hook) or an
 * attached pi Thread (a `nextTurn` message the extension adds, #231). It is never steered, since
 * a late steer would run as a turn of its own. Driven over the daemon socket as the adapters drive
 * it, with fake pi processes, regent's pi extension in a fake attached pi, and the plugin's real
 * Claude hook script.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { setupAttach } from "./attachFixture.ts";
import { socketProxy } from "./socketProxy.ts";
import {
  type CreateFixture,
  hooksOf,
  piTurn,
  setupCreate,
  createdThread,
} from "./createFixture.ts";

const BETA = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-beta"\n`;

/** A pi Thread in `project` with a live process and adapter, idle after its first turn. */
const agent = (fixture: CreateFixture, project: string, name: string) =>
  Effect.gen(function* () {
    const thread = createdThread(yield* fixture.world.dispatch("thread.create", { project, name }));
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** The notice `lead` gets when `impl` in alpha creates beta's `general-1` under it. */
const NOTICE = (requestId: string) =>
  `[regent: Thread "impl" in project "alpha" created your child "general-1" (Request ${requestId}). You are its parent, so its Reply comes to you, not to "alpha:impl". Nothing is needed from you until then.`;

/** The Request id in a create tool reply. */
const requestIdOf = (text: string) => /request_id: (\S+)/.exec(text)![1]!;

describe("the quiet notice to a named parent", () => {
  it.effect("waits without a wake or a spent wake, then arrives with the parent's next turn", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const before = yield* fixture.regent.show(lead.thread.id);

      const reply = yield* impl.link.create({ task: "Fix the bug.", parent: "beta:lead" });
      expect(reply.isError, reply.text).toBe(false);
      const requestId = requestIdOf(reply.text);
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(1);
      const waiting = yield* fixture.regent.show(lead.thread.id);
      expect(waiting).toMatchObject({
        inboxCount: 1,
        turnState: "waiting",
        wakeBudgetLeft: before.wakeBudgetLeft,
      });

      // The child's Reply wakes the parent, and the notice comes with it.
      const child = yield* fixture.regent.show("beta:general-1");
      const childProcess = yield* fixture.world.processOf(fixture.world.pi, child.id);
      yield* fixture.world.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "Fixed.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      const prompt = lead.process.prompts[1]!;
      expect(prompt).toContain(NOTICE(requestId));
      expect(prompt).toContain("Fix the bug.");
      expect(prompt).toContain(`replied to your Request ${requestId}`);
      expect(prompt.indexOf(NOTICE(requestId))).toBeLessThan(prompt.indexOf("Fixed."));
      yield* piTurn(lead.process, "Noted.");
      expect(yield* fixture.regent.show(lead.thread.id)).toMatchObject({
        inboxCount: 0,
        wakeBudgetLeft: before.wakeBudgetLeft,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not start a turn when the parent's running turn ends", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      yield* fixture.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "Keep going." });
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      yield* lead.process.startTurn;
      const reply = yield* impl.link.create({ task: "Fix the bug.", parent: "beta:lead" });
      expect(reply.isError, reply.text).toBe(false);
      yield* lead.process.endTurn("completed", "Kept going.");
      yield* lead.process.handled;
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);

      // The user's next Message starts a turn, and the notice comes with it.
      yield* fixture.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "What's new?" });
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(3);
      expect(lead.process.prompts[2]).toContain(NOTICE(requestIdOf(reply.text)));
      expect(lead.process.prompts[2]).toContain("What's new?");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "is never steered into a turn regent did not deliver, and waits for the next prompt",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate({ projects: { beta: BETA } });
        const lead = yield* agent(fixture, "beta", "lead");
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.create({ task: "Fix the bug.", parent: "beta:lead" });
        expect(reply.isError, reply.text).toBe(false);

        // A steer could arrive after the turn ended and run as a turn of its own.
        yield* lead.process.startTurnByHuman;
        yield* lead.process.endTurn("completed", "Done.");
        yield* lead.process.handled;
        yield* fixture.world.drain();
        expect(lead.process.steers).toHaveLength(0);
        expect(lead.process.prompts).toHaveLength(1);

        yield* fixture.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "What's new?" });
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(2);
        expect(lead.process.prompts[1]).toContain(NOTICE(requestIdOf(reply.text)));
      }).pipe(Effect.scoped),
  );

  it.effect("names each child of a batch, and its task", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.create({
        parent: "beta:lead",
        targets: [
          { task: "Part one.", name: "one" },
          { task: "Part two.", name: "two" },
        ],
      });
      expect(reply.isError, reply.text).toBe(false);
      const batchId = /batch_id: (\S+)/.exec(reply.text)![1]!;
      const [first, second] = [...reply.text.matchAll(/request_id: (\S+)/g)].map((m) => m[1]!);
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(1);
      yield* fixture.world.verbs.human.send({ to: { ref: lead.thread.id }, body: "Status?" });
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      expect(lead.process.prompts[1]).toContain(
        `[regent: Thread "impl" in project "alpha" created 2 children under you, in batch ${batchId}. You are their parent, so their Replies come to you, once all 2 have ended, not to "alpha:impl". Nothing is needed from you until then. Their tasks follow.]`,
      );
      expect(lead.process.prompts[1]).toContain(`[1] "one" (Request ${first}):\nPart one.`);
      expect(lead.process.prompts[1]).toContain(`[2] "two" (Request ${second}):\nPart two.`);
    }).pipe(Effect.scoped),
  );

  it.effect("is not sent when the caller is the parent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.create({ task: "Go.", parent: "impl" });
      expect(reply.isError, reply.text).toBe(false);
      yield* fixture.world.drain();
      expect(yield* fixture.regent.show(impl.thread.id)).toMatchObject({ inboxCount: 0 });
    }).pipe(Effect.scoped),
  );
});

describe("the quiet notice to a Claude parent", () => {
  it.effect("joins a turn regent did not deliver through the UserPromptSubmit hook", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ projects: { beta: BETA } });
      const leadThread = createdThread(
        yield* fixture.world.dispatch("thread.create", {
          project: "beta",
          name: "lead",
          overrides: { harness: "claude", model: "claude-haiku-5-5" },
        }),
      );
      const leadProcess = yield* fixture.world.wake(fixture.world.claude, leadThread.id);
      const hooks = hooksOf(leadProcess);
      expect(yield* hooks.prompt("p1", leadProcess.prompts[0]!)).toBe("");
      yield* hooks.stop("p1", "Ready.");
      yield* leadProcess.result({ outcome: "completed", promptRefs: leadProcess.promptRefs });
      yield* leadProcess.handled;
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.create({ task: "Fix the bug.", parent: "beta:lead" });
      expect(reply.isError, reply.text).toBe(false);
      yield* fixture.world.drain();
      expect(leadProcess.prompts).toHaveLength(1);

      // A turn the session started itself, as an attached TUI's typed prompt does.
      const printed = yield* hooks.prompt("p2", "Look around.");
      const output = JSON.parse(printed) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      };
      expect(output.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
      expect(output.hookSpecificOutput.additionalContext).toContain(
        NOTICE(requestIdOf(reply.text)),
      );
      expect(yield* fixture.regent.show(leadThread.id)).toMatchObject({ inboxCount: 0 });
      // Only once.
      yield* hooks.stop("p2", "Seen.");
      expect(yield* hooks.prompt("p3", "Again.")).toBe("");
    }).pipe(Effect.scoped),
  );
});

describe("the quiet notice to an attached pi parent", () => {
  it.effect("joins a turn the user typed as a nextTurn message, without starting a turn", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const lead = yield* fixture.idleThread;
      const { pi } = yield* fixture.attachRunning(lead.thread.id);
      const impl = yield* fixture.idleThread;
      const link = yield* fixture.world.linkOf(impl.process);
      const reply = yield* link.create({ task: "Fix the bug.", parent: lead.thread.name });
      expect(reply.isError, reply.text).toBe(false);
      yield* fixture.world.drain();
      expect(pi.sent).toHaveLength(0);

      yield* pi.humanTypes;
      expect(pi.sent).toHaveLength(1);
      expect(pi.sent[0]).toMatchObject({ deliverAs: "nextTurn", triggerTurn: false });
      expect(pi.sent[0]!.content).toContain(
        `[regent: Thread "${impl.thread.name}" in project "alpha" created your child "`,
      );
      expect(pi.sent[0]!.content).toContain("Fix the bug.");
      expect(yield* fixture.world.regent.show(lead.thread.id)).toMatchObject({ inboxCount: 0 });

      // No turn follows the user's, and the next turn carries nothing more.
      yield* pi.settles();
      yield* fixture.world.drain();
      expect((yield* fixture.world.regent.show(lead.thread.id)).turnState).toBe("waiting");
      expect(pi.sent).toHaveLength(1);
      yield* pi.humanTypes;
      expect(pi.sent).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("still waits when the daemon's answer to the turn it joined is lost (#846)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const lead = yield* fixture.idleThread;
      const proxy = yield* socketProxy(fixture.world.socketPath);
      const { pi } = yield* fixture.attachRunning(lead.thread.id, { socket: proxy.path });
      const impl = yield* fixture.idleThread;
      const link = yield* fixture.world.linkOf(impl.process);
      const reply = yield* link.create({ task: "Fix the bug.", parent: lead.thread.name });
      expect(reply.isError, reply.text).toBe(false);
      yield* fixture.world.drain();

      yield* pi.humanTypesAnswerLost(proxy);
      expect(pi.sent).toHaveLength(0);
      yield* pi.settles();
      yield* fixture.world.drain();
      expect(yield* fixture.world.regent.show(lead.thread.id)).toMatchObject({ inboxCount: 1 });

      yield* pi.humanTypes;
      expect(pi.sent).toHaveLength(1);
      expect(pi.sent[0]!.content).toContain("Fix the bug.");
      expect(yield* fixture.world.regent.show(lead.thread.id)).toMatchObject({ inboxCount: 0 });
    }).pipe(Effect.scoped),
  );
});
