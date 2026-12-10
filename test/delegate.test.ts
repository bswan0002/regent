/**
 * Delegate with implicit Reply in a shared workspace (#48), driven over the daemon socket as the
 * CLI and the adapters drive it. Fake drivers play pi, Codex, and headless Claude; the adapter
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

/** A pi parent with a live process and adapter. */
const piParent = (fixture: DelegateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.world.verbs.human.create({
      where: { project: "alpha" },
      name: name,
    })).thread;
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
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
    "a pi parent delegates to a pi child and its final message wakes the parent as the Reply",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const {
          regent,
          world: { pi },
        } = fixture;
        const parent = yield* piParent(fixture);
        // The parent's own turn ends; it is idle when the Reply comes.
        const reply = yield* parent.link.delegate({
          task: "Count the files in src.\nThen report.",
        });
        expect(reply.isError).toBe(false);
        expect(field(reply.text, "status")).toBe("started");
        expect(field(reply.text, "thread")).toBe("general-1");
        expect(field(reply.text, "next")).toBe(
          "Its Reply will wake you. Do not poll or wait. Continue other work, and end your turn when none is left.",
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
        const childProcess = yield* fixture.world.processOf(pi, child.id);
        yield* fixture.world.drain();
        expect(childProcess.prompts).toHaveLength(1);
        expect(childProcess.prompts[0]).toBe(
          `[regent: Thread "lead" delegated this Request (${requestId}) to you. Do the task. When you end your turn with nothing outstanding, your final message is sent back to "lead" as your Reply, so make it your answer; do not send it with regent_send. A regent_wait you started holds your Reply until you get its result; a background shell does not. If you can't do the task, call regent_fail with why, instead of replying.]\n\nCount the files in src.\nThen report.`,
        );
        expect(childProcess.spec.cwd).toBe(parent.process.spec.cwd);

        yield* piTurn(childProcess, "There are 42 files.");
        yield* fixture.world.drain();
        expect(parent.process.prompts).toHaveLength(2);
        expect(parent.process.prompts[1]).toBe(
          `[regent: Thread "general-1" replied to your Request ${requestId} ("Count the files in src."). Its Reply follows.]\n\nThere are 42 files.`,
        );
        const ended = yield* regent.request(requestId);
        expect(ended).toMatchObject({
          state: "replied",
          outcome: "There are 42 files.",
          requester: "alpha:lead",
          responder: "alpha:general-1",
        });
        const listed = yield* parent.link.request({ request_id: requestId });
        expect(listed.text).toContain("replied");
        expect(listed.text).toContain("There are 42 files.");
      }).pipe(Effect.scoped),
  );

  it.effect("a Reply never spends the parent's Wake budget", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
      const parent = yield* piParent(fixture);
      const sent = yield* parent.link.delegate({ task: "Say done." });
      const requestId = field(sent.text, "request_id")!;
      yield* piTurn(parent.process, "Waiting.");
      const child = yield* fixture.regent.show("general-1");
      const childProcess = yield* fixture.world.processOf(fixture.world.pi, child.id);
      yield* fixture.world.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "done");
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain(requestId);
      const shown = yield* fixture.regent.show(parent.thread.id);
      expect(shown.wakeBudgetLeft).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "The user's delegate with no parent creates a parentless child whose Reply goes to their inbox",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const result = single(
          (yield* fixture.world.verbs.human.delegate({
            where: { project: "alpha" },
            task: "Summarize the README.",
          })).delegated,
        );
        expect(result).toMatchObject({
          status: "started",
          thread: { parent: null, creator: "human" },
        });
        const childProcess = yield* fixture.world.processOf(fixture.world.pi, result.thread.id);
        yield* fixture.world.drain();
        expect(childProcess.prompts).toHaveLength(1);
        expect(childProcess.prompts[0]).toContain("[regent: the human delegated this Request");
        yield* piTurn(childProcess, "It is short.");
        yield* fixture.world.drain();
        const inbox = yield* fixture.regent.inbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]).toMatchObject({ from: "alpha:general-1" });
        expect(inbox[0]!.body).toContain("It is short.");
        const attention = yield* fixture.world.regent.attention(true);
        expect(attention).toContainEqual(
          expect.objectContaining({
            kind: "message-to-human",
            summary: expect.stringContaining(`replied to your Request ${result.requestId}`),
          }),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("The user's delegate with --parent sends the Reply to the parent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ project: "max_live_children = 1" });
      const parent = yield* piParent(fixture);
      yield* fixture.world.verbs.human.delegate({
        where: { project: "alpha" },
        task: "One.",
        parent: { ref: parent.thread.id },
      });
      // The user is not limited by max_live_children.
      const second = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Two.",
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      expect(second).toMatchObject({
        thread: { parent: parent.thread.id, creator: "human", name: "general-2" },
      });
      yield* piTurn(parent.process, "Idle.");
      const childProcess = yield* fixture.world.processOf(fixture.world.pi, second.thread.id);
      yield* fixture.world.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "Two done.");
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Two done.");
    }).pipe(Effect.scoped),
  );
});

describe("the implicit Reply's holds", () => {
  it.effect("a child with its own open delegate replies only after its grandchild's Reply", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const {
        regent,
        world: { pi },
      } = fixture;
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "Plan and delegate.", name: "mid" });
      yield* piTurn(parent.process, "Waiting.");
      const mid = yield* regent.show("mid");
      const midProcess = yield* fixture.world.processOf(pi, mid.id);
      yield* fixture.world.drain();
      expect(midProcess.prompts).toHaveLength(1);
      const midLink = yield* fixture.world.linkOf(midProcess);

      // mid delegates within its turn, then ends it: no Reply yet (quiescence).
      yield* midProcess.startTurn;
      yield* midLink.delegate({ task: "Do the leaf work.", name: "leaf" });
      yield* midProcess.endTurn("completed", "I asked leaf.");
      yield* midProcess.handled;
      const open = yield* regent.requests();
      expect(open.map((request) => request.responder)).toEqual(["alpha:mid", "alpha:leaf"]);

      const leaf = yield* regent.show("leaf");
      const leafProcess = yield* fixture.world.processOf(pi, leaf.id);
      yield* fixture.world.drain();
      expect(leafProcess.prompts).toHaveLength(1);
      yield* piTurn(leafProcess, "Leaf result.");
      // The grandchild's Reply wakes mid; mid's next completed turn is its Reply.
      yield* fixture.world.drain();
      expect(midProcess.prompts).toHaveLength(2);
      expect(midProcess.prompts[1]).toContain("Leaf result.");
      expect(parent.process.prompts).toHaveLength(1);
      yield* piTurn(midProcess, "Mid result, from leaf.");
      yield* fixture.world.drain();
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
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Try.",
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      const childProcess = yield* fixture.world.processOf(fixture.world.pi, result.thread.id);
      yield* fixture.world.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "half", "interrupted");
      yield* piTurn(childProcess, "broken", "failed");
      expect((yield* fixture.regent.request(result.requestId)).state).toBe("open");
      // The user nudges it; the turn that delivers their Message completes and is the Reply.
      yield* fixture.world.verbs.human.send({ to: { ref: result.thread.id }, body: "Go on." });
      yield* fixture.world.drain();
      expect(childProcess.prompts).toHaveLength(2);
      yield* piTurn(childProcess, "Finished.");
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Finished.");
    }).pipe(Effect.scoped),
  );

  it.effect("a turn the user typed in the attached child is never its Reply", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain, query },
      } = yield* setupAttach();
      const { thread: lead } = yield* idleThread;
      const result = single(
        (yield* verbs.human.delegate({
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

      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(result.thread.id)).recentTurns[0]?.origin).toBe("human");
      yield* pi.settles();
      yield* drain();
      expect((yield* regent.show(result.thread.id)).turnState).toBe("idle");
      const request = yield* query("request.get", { requestId: result.requestId });
      expect(request).toMatchObject({ state: "open" });
    }).pipe(Effect.scoped),
  );

  it.effect("archiving the child fails its Request, and the parent hears why", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      yield* piTurn(parent.process, "Ready.");
      const result = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Long job.",
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      const childProcess = yield* fixture.world.processOf(fixture.world.pi, result.thread.id);
      yield* fixture.world.drain();
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "Partial notes.", "interrupted");
      yield* fixture.world.regent.archive(result.thread.id);
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain(`Your Request ${result.requestId}`);
      expect(parent.process.prompts[1]).toContain("failed");
      expect(parent.process.prompts[1]).toContain(
        "alpha:general-1 was archived before it replied.",
      );
      expect(parent.process.prompts[1]).toContain("Partial notes.");
      expect(yield* fixture.regent.request(result.requestId)).toMatchObject({
        state: "failed",
        endedBy: "regent",
      });
    }).pipe(Effect.scoped),
  );
});

describe("a Claude child", () => {
  /** A Claude child of a pi parent, with its first prompt delivered to its process. */
  const claudeChild = (fixture: DelegateFixture) =>
    Effect.gen(function* () {
      const parent = yield* piParent(fixture);
      yield* piTurn(parent.process, "Ready.");
      const result = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Review the diff.",
          overrides: { harness: "claude", model: "claude-haiku-5-5" },
          parent: { ref: parent.thread.id },
        })).delegated,
      );
      const process = yield* fixture.world.processOf(fixture.world.claude, result.thread.id);
      yield* fixture.world.drain();
      expect(process.prompts).toHaveLength(1);
      return { parent, result, process, hooks: hooksOf(process) };
    });

  it.effect("replies to a pi parent once the SDK result confirms the Stop", () =>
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
      yield* fixture.world.drain();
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
        yield* fixture.world.drain();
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
      yield* fixture.world.drain();
      expect(parent.process.prompts).toHaveLength(2);
      expect(parent.process.prompts[1]).toContain("Reviewed: ship it.");
    }).pipe(Effect.scoped),
  );
});

describe("Delegate refusals", () => {
  it.effect("max_live_children refuses an agent's delegate and says how to free room", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ project: "max_live_children = 1" });
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "One." });
      const refused = yield* parent.link.delegate({ task: "Two." });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("max_live_children (1)");
      expect(refused.text).toContain("general-1");
      expect(refused.text).toContain("Settle or archive finished children");
    }).pipe(Effect.scoped),
  );

  it.effect("max_delegate_depth refuses a child too far below a parentless Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: "max_delegate_depth = 1\n" });
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "Go.", name: "mid" });
      const mid = yield* fixture.regent.show("mid");
      const midProcess = yield* fixture.world.processOf(fixture.world.pi, mid.id);
      const refused = yield* (yield* fixture.world.linkOf(midProcess)).delegate({
        task: "Deeper.",
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("max_delegate_depth (1)");
      // The user's own delegate under mid is not limited.
      const human = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Deeper.",
          parent: { ref: mid.id },
        })).delegated,
      );
      expect(human).toMatchObject({ status: "started" });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an override the role does not allow, naming what it allows", () =>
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

  it.effect("regent_roles lists every field a role sets, and only those", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        roles: {
          plain: 'description = "Plain."\n',
          full: [
            'description = "Does it all."',
            'harness = "pi"',
            'model = "big"',
            'effort = "high"',
            'permission_mode = "acceptEdits"',
            'isolation = "isolated"',
            'layout = "split"',
            'reply = ["parent", "human"]',
            'instructions = "Secret child text."',
            'launch = { env = { TOKEN = "s3cret" } }',
            'overridable = ["model", "effort"]',
            "[hooks]",
            'post-settle = ["true"]',
            'post-create = { a = ["true"], b = ["true"] }',
            "",
          ].join("\n"),
          silent: 'description = "Replies to nobody."\nreply = []\n',
        },
      });
      const parent = yield* piParent(fixture);
      const lines = (yield* parent.link.roles).text.split("\n");
      expect(lines).toContain(
        "- plain: Plain. harness yours, isolation shared, overridable: nothing.",
      );
      expect(lines).toContain(
        "- full: Does it all. harness pi, model big, effort high, permission_mode acceptEdits, isolation isolated, layout split, reply [parent, human], launch [env], hooks [post-create, post-settle], overridable: model, effort.",
      );
      expect(lines).toContain(
        "- silent: Replies to nobody. harness yours, isolation shared, reply nobody, overridable: nothing.",
      );
      expect(lines.join("\n")).not.toMatch(/Secret child text|s3cret/);
    }).pipe(Effect.scoped),
  );

  // ADR-0020: an agent's mode does not cap the Threads it creates.
  it.effect("takes an explicit broader permission mode, and a role's broader mode as it is", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        roles: { wild: 'permission_mode = "bypassPermissions"\n' },
      });
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
        permissionMode: "acceptEdits",
      })).thread;
      const process = yield* fixture.world.wake(fixture.world.pi, lead.id);
      const link = yield* fixture.world.linkOf(process);
      const broader = yield* link.delegate({
        task: "Go.",
        name: "broader",
        overrides: { permission_mode: "auto" },
      });
      expect(broader.isError, broader.text).toBe(false);
      expect((yield* fixture.regent.show("broader")).permissionMode).toBe("auto");
      const wild = yield* link.delegate({ task: "Go.", role: "wild" });
      expect(wild.isError, wild.text).toBe(false);
      expect(field(wild.text, "role")).not.toContain("stepped down");
      expect((yield* fixture.regent.show("wild-1")).permissionMode).toBe("bypassPermissions");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an isolated workspace outside a git repo, and creates no Thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const parent = yield* piParent(fixture);
      const refused = yield* parent.link.delegate({ task: "Go.", isolation: "isolated" });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(
        "is not a git repository, so it cannot get an isolated workspace",
      );
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toEqual(["lead"]);
    }).pipe(Effect.scoped),
  );
});

describe("the Wake budget and parents", () => {
  it.effect(
    "The user speaking to a parent resets its child's budget and releases what it held",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
        const {
          regent,
          world: { verbs, pi },
        } = fixture;
        const parent = yield* piParent(fixture);
        yield* parent.link.delegate({ task: "Work.", name: "kid" });
        yield* piTurn(parent.process, "Waiting.");
        const kid = yield* regent.show("kid");
        const kidProcess = yield* fixture.world.processOf(pi, kid.id);
        yield* fixture.world.drain();
        expect(kidProcess.prompts).toHaveLength(1);
        // The Request spent kid's one wake. It holds the parent's next plain Message.
        yield* piTurn(kidProcess, "half", "interrupted");
        const held = yield* parent.link.send({ to: "kid", body: "Also this." });
        expect(held.text).toMatch(/^Held:/);
        yield* verbs.human.send({ to: { ref: parent.thread.id }, body: "Carry on." });
        yield* fixture.world.drain();
        expect(kidProcess.prompts).toHaveLength(2);
        expect(kidProcess.prompts[1]).toContain("Also this.");
        expect((yield* regent.show(kid.id)).wakeBudgetLeft).toBe(1);
      }).pipe(Effect.scoped),
  );

  // #103: a turn the user types in a Codex TUI comes as the driver's `turn-started`, not a Message.
  it.effect(
    "a turn the user types to a Codex parent releases what its child held, and delivers it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: "wake_budget = 1\n" });
        const {
          regent,
          world: { verbs, codex },
        } = fixture;
        const thread = (yield* verbs.human.create({
          where: { project: "alpha" },
          name: "lead",
          harness: "codex",
          model: "gpt-6-luna",
          effort: "low",
        })).thread;
        const parent = yield* fixture.world.wake(codex, thread.id);
        const link = yield* fixture.world.linkOf(parent);
        yield* link.delegate({ task: "Work.", name: "kid" });
        yield* piTurn(parent, "Waiting.");
        const kid = yield* regent.show("kid");
        const kidProcess = yield* fixture.world.processOf(codex, kid.id);
        yield* fixture.world.drain();
        expect(kidProcess.prompts).toHaveLength(1);
        yield* piTurn(kidProcess, "half", "interrupted");
        expect((yield* link.send({ to: "kid", body: "Also this." })).text).toMatch(/^Held:/);

        yield* parent.startTurnByHuman;
        yield* parent.handled;
        yield* fixture.world.drain();
        expect(kidProcess.prompts).toHaveLength(2);
        expect(kidProcess.prompts[1]).toContain("Also this.");
        expect(yield* regent.show(kid.id)).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
      }).pipe(Effect.scoped),
  );
});

describe("Delegate across a daemon crash", () => {
  it.effect(
    "a child created just before a crash gets its Request once, and its Reply reaches the parent",
    () =>
      Effect.gen(function* () {
        const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const first = yield* setupAttach({
          ...dirs,
        }).pipe(Scope.provide(scope));
        const lead = (yield* first.world.verbs.human.create({
          where: { project: "alpha" },
          name: "lead",
        })).thread;
        const result = single(
          (yield* first.world.verbs.human.delegate({
            where: { project: "alpha" },
            task: "Survive.",
            parent: { ref: lead.id },
          })).delegated,
        );
        // The crash may fall before or after the Request was queued: either way it goes once.
        const image = yield* crashImage(dirs.stateDir);
        yield* Scope.close(scope, Exit.void);
        yield* image.restore;
        const next = yield* setupAttach({
          ...dirs,
        });

        yield* next.world.drain();
        const child = next.fake.processes.findLast((p) => p.spec.threadId === result.thread.id);
        expect(child?.prompts).toHaveLength(1);
        expect(child!.prompts[0]).toContain(`delegated this Request (${result.requestId})`);
        yield* piTurn(child!, "Survived.");
        yield* next.world.drain();
        const parent = next.fake.processes.findLast((p) => p.spec.threadId === lead.id);
        expect(parent?.prompts).toHaveLength(1);
        expect(parent!.prompts[0]).toContain("Survived.");
        expect(child!.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );
});
