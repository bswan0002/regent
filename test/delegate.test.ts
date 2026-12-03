/**
 * Delegate with implicit Reply in a shared Workspace (#48), driven over the Daemon socket as the
 * CLI and the Adapters drive it. Fake Drivers play pi, Codex, and Headless Claude; the Adapter
 * plugin's real hook script reports Claude's turns.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { setupAttach } from "./attachFixture.ts";
import { crashImage, tempStateDir } from "./harness.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { type DelegateFixture, hooksOf, setupDelegate, single } from "./delegateFixture.ts";

/** A pi Parent with a live process and Adapter. */
const piParent = (fixture: DelegateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: name }))
      .thread;
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
    return { thread, process, link };
  });

/** Field `key` of a tool reply's `key: value` lines. */
const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

/** Plays one pi turn on a prompt it was handed: start, then end with `text`. */
const piTurn = (
  process: FakeProcess,
  text: string,
  outcome: "completed" | "interrupted" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn(outcome, text);
    yield* process.handled;
  });

describe("Delegate", () => {
  it.effect(
    "a pi Parent delegates to a pi Child and its final message Wakes the Parent as the Reply",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { regent, pi } = fixture;
        const parent = yield* piParent(fixture);
        // The Parent's own turn ends; it is idle when the Reply comes.
        const reply = yield* parent.link.delegate({
          task: "Count the files in src.\nThen report.",
        });
        expect(reply.isError).toBe(false);
        expect(field(reply.text, "status")).toBe("started");
        expect(field(reply.text, "thread")).toBe("general-1");
        expect(field(reply.text, "next")).toBe(
          "Its Reply will Wake you. Do not poll or wait. Continue other work, and end your turn when none is left.",
        );
        const requestId = field(reply.text, "request_id")!;
        yield* piTurn(parent.process, "Delegated.");

        const child = yield* regent.show("general-1");
        expect(child).toMatchObject({
          parent: parent.thread.id,
          creator: parent.thread.id,
          role: "general",
          harness: "pi",
          workspace: { provider: "shared", path: child.cwd },
        });
        const childProcess = yield* fixture.processOf(pi, child.id);
        yield* fixture.drain();
        expect(childProcess.prompts).toHaveLength(1);
        expect(childProcess.prompts[0]).toBe(
          `[regent: Thread "lead" delegated this Request (${requestId}) to you. Do the task. When you end your turn with nothing outstanding, your final message is sent back to "lead" as your Reply, so make it your answer; do not send it with regent_send.]\n\nCount the files in src.\nThen report.`,
        );
        expect(childProcess.spec.cwd).toBe(parent.process.spec.cwd);

        yield* piTurn(childProcess, "There are 42 files.");
        yield* fixture.drain();
        expect(parent.process.prompts).toHaveLength(2);
        expect(parent.process.prompts[1]).toBe(
          `[regent: Thread "general-1" replied to your Request ${requestId} ("Count the files in src."). Its Reply follows.]\n\nThere are 42 files.`,
        );
        const ended = yield* regent.request(requestId);
        expect(ended).toMatchObject({
          state: "replied",
          outcome: "There are 42 files.",
          requester: "alpha/lead",
          responder: "alpha/general-1",
        });
        const listed = yield* parent.link.request({ request_id: requestId });
        expect(listed.text).toContain("replied");
        expect(listed.text).toContain("There are 42 files.");
      }).pipe(Effect.scoped),
  );

  it.effect("a Reply never spends the Parent's Wake budget", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const parent = yield* piParent(fixture);
      const sent = yield* parent.link.delegate({ task: "Say done." });
      const requestId = field(sent.text, "request_id")!;
      yield* piTurn(parent.process, "Waiting.");
      const child = yield* fixture.regent.show("general-1");
      const childProcess = yield* fixture.processOf(fixture.pi, child.id);
      yield* fixture.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "done");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain(requestId);
      const shown = yield* fixture.regent.show(parent.thread.id);
      expect(shown.wakeBudgetLeft).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a retried Delegate with the same client request id creates one Child", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const first = yield* parent.link.delegate({ task: "Once.", client_request_id: "d-1" });
      const second = yield* parent.link.delegate({ task: "Once.", client_request_id: "d-1" });
      expect(second.text).toBe(first.text);
      const threads = yield* fixture.regent.list();
      expect(threads.map((thread) => thread.name)).toEqual(["lead", "general-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "Ben's Delegate with no Parent creates a parentless Child whose Reply goes to his Inbox",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const result = single(
          (yield* fixture.verbs.ben.delegate({
            where: { project: "alpha" },
            task: "Summarize the README.",
          })).delegated,
        );
        expect(result).toMatchObject({
          status: "started",
          thread: { parent: null, creator: "ben" },
        });
        const childProcess = yield* fixture.processOf(fixture.pi, result.thread.id);
        yield* fixture.drain();
        expect(childProcess.prompts).toHaveLength(1);
        expect(childProcess.prompts[0]).toContain("[regent: the human delegated this Request");
        yield* piTurn(childProcess, "It is short.");
        yield* fixture.drain();
        const inbox = yield* fixture.regent.inbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]).toMatchObject({ from: "alpha/general-1" });
        expect(inbox[0]!.body).toContain("It is short.");
        const attention = yield* fixture.regent.attention();
        expect(attention).toContainEqual(
          expect.objectContaining({
            kind: "message-to-ben",
            summary: expect.stringContaining(`replied to your Request ${result.requestId}`),
          }),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("Ben's Delegate with --parent sends the Reply to the Parent, uncapped", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ project: "max_live_children = 1" });
      const parent = yield* piParent(fixture);
      yield* fixture.verbs.ben.delegate({
        where: { project: "alpha" },
        task: "One.",
        overrides: { permissionMode: "bypassPermissions" },
        parent: { ref: parent.thread.id },
      });
      // Ben is not limited by max_live_children.
      const second = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Two.",
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      expect(second).toMatchObject({
        thread: { parent: parent.thread.id, creator: "ben", name: "general-2" },
      });
      const first = yield* fixture.regent.show("general-1");
      expect(first.permissionMode).toBe("bypassPermissions");
      yield* piTurn(parent.process, "Idle.");
      const childProcess = yield* fixture.processOf(fixture.pi, second.thread.id);
      yield* fixture.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "Two done.");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Two done.");
    }).pipe(Effect.scoped),
  );
});

describe("the implicit Reply's holds", () => {
  it.effect("a Child with its own open Delegate replies only after its grandchild's Reply", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent, pi } = fixture;
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "Plan and delegate.", name: "mid" });
      yield* piTurn(parent.process, "Waiting.");
      const mid = yield* regent.show("mid");
      const midProcess = yield* fixture.processOf(pi, mid.id);
      yield* fixture.drain();
      expect(midProcess.prompts).toHaveLength(1);
      const midLink = yield* fixture.linkOf(midProcess);

      // mid delegates within its turn, then ends it: no Reply yet (quiescence).
      yield* midProcess.startTurn;
      yield* midLink.delegate({ task: "Do the leaf work.", name: "leaf" });
      yield* midProcess.endTurn("completed", "I asked leaf.");
      yield* midProcess.handled;
      const open = yield* regent.requests();
      expect(open.map((request) => request.responder)).toEqual(["alpha/mid", "alpha/leaf"]);

      const leaf = yield* regent.show("leaf");
      const leafProcess = yield* fixture.processOf(pi, leaf.id);
      yield* fixture.drain();
      expect(leafProcess.prompts).toHaveLength(1);
      yield* piTurn(leafProcess, "Leaf result.");
      // The grandchild's Reply Wakes mid; mid's next completed turn is its Reply.
      yield* fixture.drain();
      expect(midProcess.prompts).toHaveLength(2);
      expect(midProcess.prompts[1]).toContain("Leaf result.");
      expect(parent.process.prompts).toHaveLength(1);
      yield* piTurn(midProcess, "Mid result, from leaf.");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Mid result, from leaf.");
      expect(yield* regent.requests()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("an interrupted or failed turn does not Reply; the next completed one does", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* piTurn(parent.process, "Ready.");
      const result = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Try.",
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      const childProcess = yield* fixture.processOf(fixture.pi, result.thread.id);
      yield* fixture.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "half", "interrupted");
      yield* piTurn(childProcess, "broken", "failed");
      expect((yield* fixture.regent.request(result.requestId)).state).toBe("open");
      // Ben nudges it; the turn that delivers his Message completes and is the Reply.
      yield* fixture.verbs.ben.send({ to: { ref: result.thread.id }, body: "Go on." });
      yield* fixture.drain();
      expect(childProcess.prompts).toHaveLength(2);
      yield* piTurn(childProcess, "Finished.");
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Finished.");
    }).pipe(Effect.scoped),
  );

  it.effect("a turn Ben typed in the Attached Child is never its Reply", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, idleThread, attachRunning, drain } = yield* setupAttach();
      const { thread: lead } = yield* idleThread;
      const result = single(
        (yield* verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Investigate.",
          parent: { ref: lead.id },
        })).delegated,
      );
      yield* drain();
      const child = fake.processes.findLast((p) => p.spec.threadId === result.thread.id);
      expect(child?.prompts).toHaveLength(1);
      yield* piTurn(child!, "Halfway.", "interrupted");
      const { pi } = yield* attachRunning(result.thread.id);

      yield* pi.benTypes;
      yield* drain();
      expect((yield* regent.show(result.thread.id)).recentTurns[0]?.origin).toBe("ben");
      yield* pi.settles();
      yield* drain();
      expect((yield* regent.show(result.thread.id)).turnState).toBe("idle");
      const request = yield* regent.query("request.get", { requestId: result.requestId });
      expect(request).toMatchObject({ state: "open" });
    }).pipe(Effect.scoped),
  );

  it.effect("archiving the Child fails its Request, and the Parent hears why", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* piTurn(parent.process, "Ready.");
      const result = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Long job.",
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      const childProcess = yield* fixture.processOf(fixture.pi, result.thread.id);
      yield* fixture.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "Partial notes.", "interrupted");
      yield* fixture.regent.archive(result.thread.id);
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain(`Your Request ${result.requestId}`);
      expect(parent.process.prompts[1]).toContain("failed");
      expect(parent.process.prompts[1]).toContain(
        "alpha/general-1 was archived before it replied.",
      );
      expect(parent.process.prompts[1]).toContain("Partial notes.");
      expect(yield* fixture.regent.request(result.requestId)).toMatchObject({
        state: "failed",
        endedBy: "regent",
      });
    }).pipe(Effect.scoped),
  );
});

describe("a Claude Child", () => {
  /** A Claude Child of a pi Parent, with its first prompt delivered to its process. */
  const claudeChild = (fixture: DelegateFixture) =>
    Effect.gen(function* () {
      const parent = yield* piParent(fixture);
      yield* piTurn(parent.process, "Ready.");
      const result = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Review the diff.",
          overrides: { harness: "claude", model: "claude-haiku-5-5" },
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      const process = yield* fixture.processOf(fixture.claude, result.thread.id);
      yield* fixture.drain();
      expect(process.prompts).toHaveLength(1);
      return { parent, result, process, hooks: hooksOf(process) };
    });

  it.effect("replies to a pi Parent once the SDK result confirms the Stop", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { parent, process, hooks, result } = yield* claudeChild(fixture);
      yield* hooks.prompt("p1", process.prompts[0]!);
      yield* hooks.stop("p1", "Looks good.");
      // The Stop alone does not Reply: the SDK result may yet fail the turn.
      expect((yield* fixture.regent.request(result.requestId)).state).toBe("open");
      yield* process.result({
        outcome: "completed",
        finalText: "Looks good.",
        promptRefs: [process.promptRefs[0]!],
      });
      yield* process.handled;
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Looks good.");
    }).pipe(Effect.scoped),
  );

  it.effect("does not Reply when the SDK result fails a turn its Stop called complete", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { process, hooks, result } = yield* claudeChild(fixture);
      yield* hooks.prompt("p1", process.prompts[0]!);
      yield* hooks.stop("p1", "API Error: 429");
      yield* process.result({ outcome: "failed", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;
      expect((yield* fixture.regent.request(result.requestId)).state).toBe("open");
    }).pipe(Effect.scoped),
  );

  it.effect("does not Reply when the SDK result says a completed Stop's turn was interrupted", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { process, hooks, result } = yield* claudeChild(fixture);
      yield* hooks.prompt("p1", process.prompts[0]!);
      yield* hooks.stop("p1", "Partial.");
      yield* process.result({ outcome: "interrupted", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;
      expect((yield* fixture.regent.request(result.requestId)).state).toBe("open");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "replies from a turn its Request's prompt folded into, once the SDK result names it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { parent, process, hooks, result } = yield* claudeChild(fixture);
        // A background task's notice starts the turn, and the Request's prompt folds into it.
        yield* hooks.prompt("n1", "<task-notification>done</task-notification>");
        yield* hooks.stop("n1", "Looks good.");
        yield* process.result({
          outcome: "completed",
          finalText: "Looks good.",
          promptRefs: [process.promptRefs[0]!],
        });
        yield* process.handled;
        // The turn read the Request's prompt, so it serves the Request (#301).
        yield* fixture.drain();
        expect(parent.process.prompts).toHaveLength(2);
        expect(parent.process.prompts[1]).toContain("Looks good.");
        expect(yield* fixture.regent.request(result.requestId)).toMatchObject({ state: "replied" });
      }).pipe(Effect.scoped),
  );

  it.effect("holds the Reply for a background subagent, but not for a background shell", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { parent, process, hooks, result } = yield* claudeChild(fixture);
      yield* hooks.prompt("p1", process.prompts[0]!);
      yield* hooks.subagentStart("agent-1");
      yield* hooks.stop("p1", "Started a reviewer.", [{ type: "local_agent", id: "agent-1" }]);
      yield* process.result({
        outcome: "completed",
        finalText: "Started a reviewer.",
        promptRefs: [process.promptRefs[0]!],
      });
      yield* process.handled;
      expect((yield* fixture.regent.request(result.requestId)).state).toBe("open");

      // The subagent's hand-back starts the next turn; a dev server still runs in the background.
      yield* hooks.subagentStop("agent-1");
      yield* process.startTurn;
      yield* hooks.prompt("p2", '<agent-message from="agent-1">Reviewed.</agent-message>');
      yield* hooks.stop("p2", "Reviewed: ship it.", [{ type: "local_bash", id: "server" }]);
      yield* process.result({ outcome: "completed", finalText: "Reviewed: ship it." });
      yield* process.handled;
      yield* fixture.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Reviewed: ship it.");
    }).pipe(Effect.scoped),
  );
});

describe("Delegate refusals", () => {
  it.effect("max_live_children refuses an agent's Delegate and says how to free room", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ project: "max_live_children = 1" });
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "One." });
      const refused = yield* parent.link.delegate({ task: "Two." });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("max_live_children (1)");
      expect(refused.text).toContain("general-1");
      expect(refused.text).toContain("Archive finished Children");
    }).pipe(Effect.scoped),
  );

  it.effect("max_delegate_depth refuses a Child too far below a parentless Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "max_delegate_depth = 1\n" });
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "Go.", name: "mid" });
      const mid = yield* fixture.regent.show("mid");
      const midProcess = yield* fixture.processOf(fixture.pi, mid.id);
      const refused = yield* (yield* fixture.linkOf(midProcess)).delegate({ task: "Deeper." });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("max_delegate_depth (1)");
      // Ben's own Delegate under mid is not limited.
      const ben = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Deeper.",
          parent: { ref: mid.id },
        })).delegated,
      );
      expect(ben).toMatchObject({ status: "started" });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an override the Role does not allow, naming what it allows", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        roles: { reviewer: 'description = "Reviews."\noverridable = ["model"]\n' },
      });
      const parent = yield* piParent(fixture);
      const refused = yield* parent.link.delegate({
        task: "Review.",
        role: "reviewer",
        overrides: { harness: "claude" },
      });
      expect(refused).toEqual({
        isError: true,
        text: 'Role "reviewer" does not let an agent override harness. It allows: model.',
      });
      const roles = yield* parent.link.roles;
      expect(roles.text).toContain("- reviewer: Reviews.");
      expect(roles.text).toContain("overridable: model");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses an explicit broader Permission mode, and steps a Role's broader mode down",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          roles: { wild: 'permission_mode = "bypassPermissions"\n' },
        });
        const lead = (yield* fixture.verbs.ben.create({
          where: { project: "alpha" },
          name: "lead",
          permissionMode: "acceptEdits",
        })).thread;
        const process = yield* fixture.wake(fixture.pi, lead.id);
        const link = yield* fixture.linkOf(process);
        const refused = yield* link.delegate({
          task: "Go.",
          overrides: { permission_mode: "auto" },
        });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain("auto");
        const stepped = yield* link.delegate({ task: "Go.", role: "wild" });
        expect(stepped.isError).toBe(false);
        expect(field(stepped.text, "role")).toContain("stepped down from bypassPermissions");
        expect((yield* fixture.regent.show("wild-1")).permissionMode).toBe("acceptEdits");
      }).pipe(Effect.scoped),
  );

  it.effect("refuses an isolated Workspace outside a git repo, and creates no Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const refused = yield* parent.link.delegate({ task: "Go.", isolation: "isolated" });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(
        "is not a git repository, so it cannot get an isolated Workspace",
      );
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
    }).pipe(Effect.scoped),
  );
});

describe("the Wake budget and Parents", () => {
  it.effect("Ben speaking to a Parent resets its Child's budget and releases what it held", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const { regent, verbs, pi } = fixture;
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "Work.", name: "kid" });
      yield* piTurn(parent.process, "Waiting.");
      const kid = yield* regent.show("kid");
      const kidProcess = yield* fixture.processOf(pi, kid.id);
      yield* fixture.drain();
      expect(kidProcess.prompts).toHaveLength(1);
      // The Request spent kid's one Wake. It holds the Parent's next plain Message.
      yield* piTurn(kidProcess, "half", "interrupted");
      const held = yield* parent.link.send({ to: "kid", body: "Also this." });
      expect(held.text).toMatch(/^Held:/);
      yield* verbs.ben.send({ to: { ref: parent.thread.id }, body: "Carry on." });
      yield* fixture.drain();
      expect(kidProcess.prompts).toHaveLength(2);
      expect(kidProcess.prompts[1]).toContain("Also this.");
      expect((yield* regent.show(kid.id)).wakeBudgetLeft).toBe(1);
    }).pipe(Effect.scoped),
  );

  // #103: a turn Ben types in a Codex TUI comes as the Driver's `turn-started`, not a Message.
  it.effect(
    "a turn Ben types to a Codex Parent releases what its Child held, and delivers it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
        const { regent, verbs, codex } = fixture;
        const thread = (yield* verbs.ben.create({
          where: { project: "alpha" },
          name: "lead",
          harness: "codex",
          model: "gpt-6-luna@low",
        })).thread;
        const parent = yield* fixture.wake(codex, thread.id);
        const link = yield* fixture.linkOf(parent);
        yield* link.delegate({ task: "Work.", name: "kid" });
        yield* piTurn(parent, "Waiting.");
        const kid = yield* regent.show("kid");
        const kidProcess = yield* fixture.processOf(codex, kid.id);
        yield* fixture.drain();
        expect(kidProcess.prompts).toHaveLength(1);
        yield* piTurn(kidProcess, "half", "interrupted");
        expect((yield* link.send({ to: "kid", body: "Also this." })).text).toMatch(/^Held:/);

        yield* parent.startTurnByBen;
        yield* parent.handled;
        yield* fixture.drain();
        expect(kidProcess.prompts).toHaveLength(2);
        expect(kidProcess.prompts[1]).toContain("Also this.");
        expect(yield* regent.show(kid.id)).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
      }).pipe(Effect.scoped),
  );
});

describe("Delegate across a Daemon crash", () => {
  it.effect(
    "a Child created just before a crash gets its Request once, and its Reply reaches the Parent",
    () =>
      Effect.gen(function* () {
        const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const first = yield* setupAttach({ dirs }).pipe(Scope.provide(scope));
        const lead = (yield* first.verbs.ben.create({ where: { project: "alpha" }, name: "lead" }))
          .thread;
        const result = single(
          (yield* first.verbs.ben.delegate({
            where: { project: "alpha" },
            task: "Survive.",
            parent: { ref: lead.id },
          })).delegated,
        );
        // The crash may fall before or after the Request was queued: either way it goes once.
        const image = yield* crashImage(dirs.stateDir);
        yield* Scope.close(scope, Exit.void);
        yield* image.restore;
        const next = yield* setupAttach({ dirs });

        yield* next.drain();
        const child = next.fake.processes.findLast((p) => p.spec.threadId === result.thread.id);
        expect(child?.prompts).toHaveLength(1);
        expect(child!.prompts[0]).toContain(`delegated this Request (${result.requestId})`);
        yield* piTurn(child!, "Survived.");
        yield* next.drain();
        const parent = next.fake.processes.findLast((p) => p.spec.threadId === lead.id);
        expect(parent?.prompts).toHaveLength(1);
        expect(parent!.prompts[0]).toContain("Survived.");
        expect(child!.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );
});
