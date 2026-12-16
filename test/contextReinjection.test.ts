/**
 * Context after compaction and `/clear`, and the continuation on detach (#52), driven over the
 * daemon socket as the adapters drive it: Claude through the plugin's real hook script, pi
 * through regent's real extension in a fake pi, and Codex through its driver's compaction
 * report. Create guidance in the adapters' tools and instructions is checked at the tool list.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { COMPACT_TASK_CHARS } from "../src/requests/reminder.ts";
import { LEAD_BLOCK, LEAD_ROLE, roleBlocksIn, setupAttach } from "./attachFixture.ts";
import { type CreateFixture, hooksOf, setupCreate, single } from "./createFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { accepted, rejected } from "./harness.ts";
import { socketProxy } from "./socketProxy.ts";

const REVIEWER_ROLE = [
  'description = "Reviews diffs."',
  'harness = "claude"',
  'model = "claude-haiku-5-5"',
  'instructions = "Review strictly. Cite file and line."',
].join("\n");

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

/** A pi parent that creates a Claude reviewer child with `task`, whose first turn has started. */
const claudeChild = (fixture: CreateFixture, task: string) =>
  Effect.gen(function* () {
    const lead = (yield* fixture.world.verbs.human.create({
      where: { project: "alpha" },
      name: "lead",
    })).thread;
    const leadProcess = yield* fixture.world.wake(fixture.world.pi, lead.id);
    yield* piTurn(leadProcess, "Ready.");
    const result = single(
      yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        task,
        role: "reviewer",
        parent: { ref: lead.id },
      }),
    );
    const process = yield* fixture.world.processOf(fixture.world.claude, result.thread.id);
    expect(process.prompts).toHaveLength(1);
    const hooks = hooksOf(process);
    yield* hooks.prompt("p1", process.prompts[0]!);
    return { lead, leadProcess, result, process, hooks };
  });

describe("a Claude Thread after compaction", () => {
  it.effect(
    "gets its role, the create guidance, its Request, and its open Requests back from the hook",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate({ roles: { reviewer: REVIEWER_ROLE } });
        const long = `Review the diff.\n${"x".repeat(COMPACT_TASK_CHARS)}TAIL-OF-TASK`;
        const { result, process, hooks } = yield* claudeChild(fixture, long);
        // The child creates its own child: an open outgoing Request.
        const link = yield* fixture.world.linkOf(process);
        const sub = yield* link.create({
          task: "Check the tests.\nAll of them.",
          name: "tester",
        });
        expect(sub.isError).toBe(false);

        const reminder = yield* hooks.sessionStart("compact");
        expect(reminder).toBeDefined();
        expect(reminder).toContain("[regent: Your context was compacted.");
        expect(reminder).toContain(
          '<regent-role name="reviewer">\nReview strictly. Cite file and line.\n</regent-role>',
        );
        expect(reminder).toContain("(Agent in the foreground)");
        expect(reminder).toContain(
          `You are serving Request ${result.requestId} from Thread "lead".`,
        );
        expect(reminder).toContain(
          "If you can't do the task, call regent_fail with why, instead of replying.",
        );
        expect(reminder).toContain(
          "A regent_wait you started holds your Reply until you get its result; a background shell does not.",
        );
        // After compaction the task is cut to its first ~2 KB, with a pointer to the rest.
        expect(reminder).toContain("Review the diff.");
        expect(reminder).not.toContain("TAIL-OF-TASK");
        expect(reminder).toContain(`(the rest is in regent_request ${result.requestId})`);
        expect(reminder).toMatch(/- \S+ \(create\) to Thread "tester": Check the tests\./);
        // The Request stays open across it.
        expect((yield* fixture.regent.request(result.requestId!)).state).toBe("open");
      }).pipe(Effect.scoped),
  );

  it.effect("gets its role's instructions as the config sets them now (#497)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ roles: { reviewer: REVIEWER_ROLE } });
      const { hooks } = yield* claudeChild(fixture, "Review the diff.");
      fixture.world.writeRole(
        "reviewer",
        REVIEWER_ROLE.replace("Review strictly.", "Review gently."),
      );
      expect(yield* hooks.sessionStart("compact")).toContain(
        '<regent-role name="reviewer">\nReview gently. Cite file and line.\n</regent-role>',
      );
    }).pipe(Effect.scoped),
  );

  it.effect("prints nothing for a Thread with nothing to keep", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const thread = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "solo",
        overrides: { harness: "claude", model: "claude-haiku-5-5" },
      })).thread;
      const process = yield* fixture.world.wake(fixture.world.claude, thread.id);
      expect(yield* hooksOf(process).sessionStart("compact")).toBeUndefined();
      // A session's first start is no compaction.
      expect(yield* hooksOf(process).sessionStart("startup")).toBeUndefined();
    }).pipe(Effect.scoped),
  );
  it.effect(
    "serving a Request with no recipients, is told of its task but of no Reply (#830)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate({ roles: { reviewer: REVIEWER_ROLE } });
        const result = single(
          yield* fixture.world.verbs.human.create({
            where: { project: "alpha" },
            task: "Note it.",
            role: "reviewer",
            reply: [],
          }),
        );
        const process = yield* fixture.world.processOf(fixture.world.claude, result.thread.id);
        const hooks = hooksOf(process);
        yield* hooks.prompt("p1", process.prompts[0]!);
        const reminder = yield* hooks.sessionStart("compact");
        expect(reminder).toContain(`You are serving Request ${result.requestId} from the human.`);
        expect(reminder).toContain("Note it.");
        expect(reminder).not.toContain("your final message is sent back");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps its Request open through a /compact turn, which says nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ roles: { reviewer: REVIEWER_ROLE } });
      const { result, process, hooks } = yield* claudeChild(fixture, "Review the diff.");
      yield* hooks.stop("p1", "Halfway.");
      yield* process.result({ outcome: "interrupted", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;

      yield* fixture.world.verbs.human.send({ to: { ref: result.thread.id }, body: "/compact" });
      yield* fixture.world.drain();
      expect(process.prompts).toHaveLength(2);
      yield* process.startTurn;
      yield* hooks.prompt("p2", "/compact");
      expect(yield* hooks.sessionStart("compact")).toContain(result.requestId);
      yield* hooks.stop("p2", "");
      yield* process.result({ outcome: "completed", promptRefs: [process.promptRefs[1]!] });
      yield* process.handled;
      expect((yield* fixture.regent.request(result.requestId!)).state).toBe("open");
    }).pipe(Effect.scoped),
  );
});

describe("a Claude Thread after /clear", () => {
  it.effect("gets the whole task again, still serving its Request, which stays open", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ roles: { reviewer: REVIEWER_ROLE } });
      const long = `Review the diff.\n${"x".repeat(COMPACT_TASK_CHARS)}TAIL-OF-TASK`;
      const { result, process, hooks } = yield* claudeChild(fixture, long);
      yield* hooks.stop("p1", "Halfway.");
      yield* process.result({
        outcome: "interrupted",
        promptRefs: [process.promptRefs[0]!],
      });
      yield* process.handled;

      yield* hooks.fire("SessionEnd", { reason: "clear" });
      const reminder = yield* hooks.sessionStart("clear", "session-after-clear");
      expect(reminder).toContain("[regent: Your session was cleared.");
      expect(reminder).toContain(
        `You are still serving Request ${result.requestId} from Thread "lead".`,
      );
      expect(reminder).toContain("TAIL-OF-TASK");
      expect(reminder).toContain("Review strictly.");
      expect(reminder).toContain(
        "A regent_wait you started holds your Reply until you get its result; a background shell does not.",
      );
      const child = yield* fixture.regent.show(result.thread.id);
      expect(child.session.current).toBe("session-after-clear");
      expect((yield* fixture.regent.request(result.requestId!)).state).toBe("open");
    }).pipe(Effect.scoped),
  );
});

describe("a Claude Thread with an open batch", () => {
  it.effect(
    "gets the batch, its wake policy, and its open Requests back after compaction and /clear",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate({ roles: { reviewer: REVIEWER_ROLE } });
        const { process, hooks } = yield* claudeChild(fixture, "Review the diff.");
        const link = yield* fixture.world.linkOf(process);
        const sent = yield* link.create({
          targets: [
            { task: "Read the parser.\nAll of it.", name: "parser" },
            { task: "Read the lexer.", name: "lexer" },
          ],
        });
        expect(sent.isError).toBe(false);
        const batchId = /batch_id: (\S+)/.exec(sent.text)![1]!;
        const batch = yield* fixture.regent.batch(batchId);
        const [parser, lexer] = batch.requests;
        // One Request ends: it is no longer listed, and the batch still waits on the other.
        expect((yield* link.cancel({ request_id: parser!.id })).isError).toBe(false);
        const listed = [
          `- Batch ${batchId}, wake all: 1 of its 2 Requests is still open. Their Replies wake you once, when all have ended.`,
          `  - ${lexer!.id} (create) to Thread "lexer": Read the lexer.`,
        ].join("\n");
        const compacted = yield* hooks.sessionStart("compact");
        expect(compacted).toContain(listed);
        expect(compacted).not.toContain(parser!.id);

        yield* hooks.stop("p1", "Waiting on the batch.");
        yield* process.result({ outcome: "completed", promptRefs: [process.promptRefs[0]!] });
        yield* process.handled;
        yield* hooks.fire("SessionEnd", { reason: "clear" });
        expect(yield* hooks.sessionStart("clear", "session-after-clear")).toContain(listed);
      }).pipe(Effect.scoped),
  );
});

describe("a pi Thread", () => {
  /** A pi child of an idle pi parent, attached so its extension runs in a fake pi. */
  const attachedChild = Effect.gen(function* () {
    const fixture = yield* setupAttach();
    const { thread: lead } = yield* fixture.idleThread;
    const result = single(
      yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        task: "Investigate the flaky test.\nReport the cause.",
        parent: { ref: lead.id },
      }),
    );
    const child = yield* fixture.world.processOf(fixture.fake, result.thread.id);
    expect(child.prompts).toHaveLength(1);
    yield* piTurn(child, "Halfway.", "interrupted");
    const attached = yield* fixture.attachRunning(result.thread.id);
    return { fixture, result, ...attached };
  });

  it.effect("gets the reminder for its next turn after compaction", () =>
    Effect.gen(function* () {
      const { result, pi } = yield* attachedChild;
      const before = pi.sent.length;
      yield* pi.emit("session_compact", { reason: "threshold", willRetry: false });
      expect(pi.sent.length).toBe(before + 1);
      const sent = pi.sent.at(-1)!;
      expect(sent.deliverAs).toBe("nextTurn");
      expect(sent.content).toContain("[regent: Your context was compacted.");
      expect(sent.content).toContain(`You are serving Request ${result.requestId}`);
      expect(sent.content).toContain("regent_create starts a subagent as a child Thread.");
    }).pipe(Effect.scoped),
  );

  it.effect("gets its open batch back after compaction and in a new session", () =>
    Effect.gen(function* () {
      const { fixture, pi, wrapper, tui } = yield* attachedChild;
      const sent = yield* pi.callTool("regent_create", {
        targets: [
          { task: "Check Linux.", name: "linux" },
          { task: "Check macOS.", name: "macos" },
        ],
        wake: "each",
      });
      expect(sent.isError).toBe(false);
      const batchId = /batch_id: (\S+)/.exec(sent.text)![1]!;
      const batch = yield* fixture.world.query("request.get", { requestId: batchId });
      if (!("requests" in batch)) throw new Error("expected a batch");
      const [linux, macos] = batch.requests;
      const listed = [
        `- Batch ${batchId}, wake each: 2 of its 2 Requests are still open. Each Reply wakes you.`,
        `  - ${linux!.id} (create) to Thread "linux": Check Linux.`,
        `  - ${macos!.id} (create) to Thread "macos": Check macOS.`,
      ].join("\n");

      yield* pi.emit("session_compact", { reason: "threshold", willRetry: false });
      expect(pi.sent.at(-1)!.content).toContain(listed);

      const previous = tui.args[1]!;
      const next = fixture.loadExtension(wrapper.env, `${previous}.new`);
      yield* next.emit("session_start", { reason: "new", previousSessionFile: previous });
      expect(next.sent[0]!.content).toContain(listed);
    }).pipe(Effect.scoped),
  );

  it.effect("gets the whole task again in a new session, and its Request stays open", () =>
    Effect.gen(function* () {
      const { fixture, result, wrapper, tui } = yield* attachedChild;
      const previous = tui.args[1]!;
      const next = `${previous}.new`;
      const pi = fixture.loadExtension(wrapper.env, next);
      yield* pi.emit("session_start", { reason: "new", previousSessionFile: previous });
      expect(pi.sent).toHaveLength(1);
      expect(pi.sent[0]!.deliverAs).toBe("nextTurn");
      expect(pi.sent[0]!.content).toContain("[regent: Your session was cleared.");
      expect(pi.sent[0]!.content).toContain(`You are still serving Request ${result.requestId}`);
      expect(pi.sent[0]!.content).toContain("Investigate the flaky test.\nReport the cause.");
      const request = yield* fixture.world.query("request.get", { requestId: result.requestId! });
      expect(request).toMatchObject({ state: "open" });
    }).pipe(Effect.scoped),
  );
});

const blocksIn = roleBlocksIn;

describe("a Thread born attached, whose first turn the user types (#842)", () => {
  const piBornAttached = Effect.gen(function* () {
    const fixture = yield* setupAttach({ roles: { lead: LEAD_ROLE } });
    const human = fixture.world.verbs.human;
    const { thread } = yield* human.create({ where: { project: "alpha" }, role: "lead" });
    const attached = yield* fixture.attachRunning(thread.id);
    return { fixture, human, thread, ...attached };
  });

  it.effect("pi: gets its role's instructions in that turn, and only once", () =>
    Effect.gen(function* () {
      const { human, thread, pi } = yield* piBornAttached;
      expect(pi.sent).toHaveLength(0);

      yield* pi.humanTypes;
      expect(pi.sent).toHaveLength(1);
      expect(pi.sent[0]).toMatchObject({
        content: LEAD_BLOCK,
        deliverAs: "nextTurn",
        triggerTurn: false,
      });
      yield* pi.settles();

      // Neither the next typed turn nor the first Message regent delivers repeats them.
      yield* pi.humanTypes;
      yield* pi.settles();
      expect(pi.sent).toHaveLength(1);
      yield* human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
      yield* pi.received(2);
      expect(pi.sent[1]!.content).toContain("Take ticket 7.");
      expect(pi.sent[1]!.content).not.toContain("<regent-role");
    }).pipe(Effect.scoped),
  );

  it.effect("pi: gets them once when a Message regent delivers starts its first turn", () =>
    Effect.gen(function* () {
      const { human, thread, pi } = yield* piBornAttached;
      yield* human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
      yield* pi.received(1);
      // The push leaves them to the turn it starts (#847).
      expect(pi.sent[0]!.content).not.toContain("<regent-role");
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      expect(pi.sent[1]).toMatchObject({ content: LEAD_BLOCK, deliverAs: "nextTurn" });
      yield* pi.settles();
      yield* pi.humanTypes;
      expect(blocksIn(pi.sent.map((sent) => sent.content))).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "pi: gets them once in a turn typed while a Message pushed to pi is unread (#847)",
    () =>
      Effect.gen(function* () {
        const { human, thread, pi } = yield* piBornAttached;
        yield* human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
        yield* pi.received(1);
        yield* pi.humanTypes;
        expect(pi.sent).toHaveLength(2);
        expect(pi.sent[1]).toMatchObject({ content: LEAD_BLOCK, deliverAs: "nextTurn" });
        // pi reads the Message into the running turn: it repeats nothing.
        yield* pi.reads(pi.sent[0]!.deliveryId);
        yield* pi.settles();
        expect(blocksIn(pi.sent.map((sent) => sent.content))).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "pi: a session made new before the first turn gets them once, in that turn (#847)",
    () =>
      Effect.gen(function* () {
        const { fixture, wrapper, tui } = yield* piBornAttached;
        const previous = tui.args[1]!;
        const next = fixture.loadExtension(wrapper.env, `${previous}.new`);
        yield* next.emit("session_start", { reason: "new", previousSessionFile: previous });
        yield* next.humanTypes;
        yield* next.settles();
        yield* next.humanTypes;
        expect(blocksIn(next.sent.map((sent) => sent.content))).toBe(1);
        expect(next.sent.at(-1)!.content).toBe(LEAD_BLOCK);
      }).pipe(Effect.scoped),
  );

  it.effect("pi: a session made new after the first turn gets them back once (#847)", () =>
    Effect.gen(function* () {
      const { fixture, wrapper, tui, pi } = yield* piBornAttached;
      yield* pi.humanTypes;
      yield* pi.settles();
      const previous = tui.args[1]!;
      const next = fixture.loadExtension(wrapper.env, `${previous}.new`);
      yield* next.emit("session_start", { reason: "new", previousSessionFile: previous });
      expect(next.sent).toHaveLength(1);
      expect(next.sent[0]!.content).toContain("[regent: Your session was cleared.");
      yield* next.humanTypes;
      expect(blocksIn(next.sent.map((sent) => sent.content))).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("pi: still gets them when the daemon's answer to its first turn is lost (#846)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ roles: { lead: LEAD_ROLE } });
      const { thread } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        role: "lead",
      });
      const proxy = yield* socketProxy(fixture.world.socketPath);
      const { pi } = yield* fixture.attachRunning(thread.id, { socket: proxy.path });

      yield* pi.humanTypesAnswerLost(proxy);
      expect(pi.sent).toHaveLength(0);
      yield* pi.settles();

      yield* pi.humanTypes;
      expect(pi.sent).toHaveLength(1);
      expect(pi.sent[0]).toMatchObject({ content: LEAD_BLOCK, deliverAs: "nextTurn" });
      yield* pi.settles();
      yield* pi.humanTypes;
      expect(pi.sent).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("pi: still gets them when the answer to a pushed Message's turn is lost (#847)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ roles: { lead: LEAD_ROLE } });
      const { thread } = yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        role: "lead",
      });
      const proxy = yield* socketProxy(fixture.world.socketPath);
      const { pi } = yield* fixture.attachRunning(thread.id, { socket: proxy.path });
      yield* fixture.world.verbs.human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
      yield* pi.received(1);

      // The push lacks the block, and the answer that carried it never reaches pi.
      proxy.cutAtNext({ forward: false });
      yield* pi.emit("before_agent_start", {
        messageType: "custom",
        message: { customType: "regent", details: { deliveryId: pi.sent[0]!.deliveryId } },
      });
      proxy.release();
      yield* pi.emit("agent_start");
      yield* pi.reads(pi.sent[0]!.deliveryId);
      yield* pi.settles();
      expect(blocksIn(pi.sent.map((sent) => sent.content))).toBe(0);

      yield* pi.humanTypes;
      expect(pi.sent.at(-1)).toMatchObject({ content: LEAD_BLOCK, deliverAs: "nextTurn" });
    }).pipe(Effect.scoped),
  );

  it.effect("Claude: gets them from the UserPromptSubmit hook, and only once", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ harness: "claude", roles: { lead: LEAD_ROLE } });
      const { verbs, layout, regent } = fixture.world;
      const { thread } = yield* verbs.human.create({ where: { project: "alpha" }, role: "lead" });
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = fixture.wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      const sessionRef = (yield* regent.show(thread.id)).session.current as string;
      const hooks = hooksOf({ sessionRef, spec: { env: wrapper.env } });

      const printed = JSON.parse(yield* hooks.prompt("p1", "What is your role?")) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      };
      expect(printed.hookSpecificOutput).toEqual({
        hookEventName: "UserPromptSubmit",
        additionalContext: LEAD_BLOCK,
      });
      yield* hooks.stop("p1", "The lead.");
      expect(yield* hooks.prompt("p2", "Again?")).toBe("");
    }).pipe(Effect.scoped),
  );
});

describe.each(["codex", "opencode"] as const)(
  "a %s Thread born attached, whose first turn the user types (#844)",
  (harness) => {
    it.effect("has its role's instructions in the session, so no Message repeats them", () =>
      Effect.gen(function* () {
        const { world } = yield* setupAttach({ harness, roles: { lead: LEAD_ROLE } });
        const { human } = world.verbs;
        const { thread } = yield* human.create({ where: { project: "alpha" }, role: "lead" });
        yield* human.attach({ thread: { ref: thread.id } });
        const process = yield* world.processOf(world[harness], thread.id);
        expect(process.spec.roleInstructions).toBe(LEAD_BLOCK);

        yield* human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
        yield* world.drain();
        expect(process.prompts).toHaveLength(1);
        expect(process.prompts[0]).toContain("Take ticket 7.");
        expect(process.prompts[0]).not.toContain("<regent-role");
      }).pipe(Effect.scoped),
    );

    it.effect(
      `has a role edited after its TUI started the process, before the first Message, ${harness === "opencode" ? "put in the session by that Message" : "at its next launch only"} (#848)`,
      () =>
        Effect.gen(function* () {
          const { world } = yield* setupAttach({ harness, roles: { lead: LEAD_ROLE } });
          const { human } = world.verbs;
          const { thread } = yield* human.create({ where: { project: "alpha" }, role: "lead" });
          yield* human.attach({ thread: { ref: thread.id } });
          const process = yield* world.processOf(world[harness], thread.id);
          expect(process.spec.roleInstructions).toBe(LEAD_BLOCK);

          world.writeRole("lead", `instructions = "Lead, edited."\n`);
          yield* human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
          yield* world.drain();
          const edited = '<regent-role name="lead">\nLead, edited.\n</regent-role>';
          // Neither harness gets the role in a prompt: the session's instructions carry it.
          expect(blocksIn(process.prompts)).toBe(0);
          expect(process.roleInstructions).toEqual(harness === "opencode" ? [edited] : []);

          // The role the session holds now is not put again.
          yield* piTurn(process, "On it.");
          yield* human.send({ to: { ref: thread.id }, body: "Take ticket 8." });
          yield* world.drain();
          expect(process.prompts).toHaveLength(2);
          expect(process.roleInstructions).toEqual(harness === "opencode" ? [edited] : []);
        }).pipe(Effect.scoped),
    );
  },
);

describe("a Thread whose TUI opens before the first Message after a harness swap (#851)", () => {
  const BRIEF = "The parser is half ported.";
  /** A lead on pi, or on Claude for a swap to pi, that has written its brief and changed harness. */
  const swappedTo = (harness: "pi" | "claude" | "codex" | "opencode") =>
    Effect.gen(function* () {
      const from = harness === "pi" ? "claude" : "pi";
      const fixture = yield* setupAttach({
        roles: { lead: LEAD_ROLE },
        drivers: ({ pi, claude, codex, opencode }) => ({
          pi: pi.driver,
          claude: claude.driver,
          codex: codex.driver,
          opencode: opencode.driver,
        }),
      });
      const { world } = fixture;
      const { thread } = yield* world.verbs.human.create({
        where: { project: "alpha" },
        role: "lead",
        name: "lead",
        overrides: { harness: from },
      });
      const process = yield* world.wake(world[from], thread.id);
      const turn = (n: number, final: string) =>
        from === "pi"
          ? piTurn(process, final)
          : Effect.gen(function* () {
              const hooks = hooksOf(process);
              yield* hooks.prompt(`p${n}`, process.prompts[n]!);
              yield* hooks.stop(`p${n}`, final);
              yield* process.result({
                outcome: "completed",
                promptRefs: [process.promptRefs[n]!],
              });
              yield* process.handled;
            });
      yield* turn(0, "Hi.");
      yield* world.dispatch("thread.set", { harness, brief: true }, thread.id);
      yield* world.drain();
      yield* turn(1, BRIEF);
      yield* world.drain();
      expect(yield* world.regent.show(thread.id)).toMatchObject({ harness });
      return { ...fixture, thread };
    });

  it.effect("pi: the turn the user types has the brief and the role, once", () =>
    Effect.gen(function* () {
      const { thread, world, attachRunning } = yield* swappedTo("pi");
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      expect(pi.sent).toHaveLength(1);
      expect(pi.sent[0]!.content).toContain(BRIEF);
      expect(pi.sent[0]!.content).toContain(LEAD_BLOCK);
      yield* pi.settles();
      yield* pi.humanTypes;
      yield* pi.settles();
      expect(pi.sent).toHaveLength(1);

      const refused = yield* rejected(
        world.dispatch("thread.set", { harness: "claude" }, thread.id),
      );
      expect(refused.error.message).toContain(
        "it is attached. Run `regent detach alpha:lead`, or close its TUI, and then run this again",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "pi: a turn typed while the first Message is unread has the brief and the role, once (#847)",
    () =>
      Effect.gen(function* () {
        const { thread, world, attachRunning } = yield* swappedTo("pi");
        const { pi } = yield* attachRunning(thread.id);
        yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
        yield* pi.received(1);
        expect(pi.sent[0]!.content).not.toContain(BRIEF);
        yield* pi.humanTypes;
        yield* pi.reads(pi.sent[0]!.deliveryId);
        yield* pi.settles();
        const texts = pi.sent.map((sent) => sent.content);
        expect(texts.join("\n").split(BRIEF).length - 1).toBe(1);
        expect(blocksIn(texts)).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect("pi: a session made new before the first turn has the brief and the role, once", () =>
    Effect.gen(function* () {
      const { thread, attachRunning, loadExtension } = yield* swappedTo("pi");
      const { wrapper, tui } = yield* attachRunning(thread.id);
      const previous = tui.args[1]!;
      const next = loadExtension(wrapper.env, `${previous}.new`);
      yield* next.emit("session_start", { reason: "new", previousSessionFile: previous });
      yield* next.humanTypes;
      yield* next.settles();
      const texts = next.sent.map((sent) => sent.content);
      expect(texts.join("\n")).toContain(BRIEF);
      expect(blocksIn(texts)).toBe(1);
      // The seed's reminder holds what a /new's would: the session gets it once.
      expect(texts.join("\n").split("<regent-create-guidance>").length - 1).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("Claude: /clear before the first turn leaves the brief and the role to it, once", () =>
    Effect.gen(function* () {
      const { thread, world, wrapperFor } = yield* swappedTo("claude");
      yield* world.verbs.human.attach({ thread: { ref: thread.id } });
      yield* world.layout.opened(1);
      const wrapper = wrapperFor(world.layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      const sessionRef = (yield* world.regent.show(thread.id)).session.current as string;
      const hooks = hooksOf({ sessionRef, spec: { env: wrapper.env } });
      yield* hooks.fire("SessionEnd", { reason: "clear" });
      const printed = yield* hooks.sessionStart("clear", "cleared-session");
      const cleared = hooksOf({ sessionRef: "cleared-session", spec: { env: wrapper.env } });
      const first = yield* cleared.prompt("t1", "Where are we?");
      expect(first).toContain(BRIEF);
      expect(blocksIn([printed, first])).toBe(1);
      expect(`${printed}${first}`.split("<regent-create-guidance>").length - 1).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("Claude: the turn the user types has the brief and the role, once", () =>
    Effect.gen(function* () {
      const { thread, world, wrapperFor } = yield* swappedTo("claude");
      yield* world.verbs.human.attach({ thread: { ref: thread.id } });
      yield* world.layout.opened(1);
      const wrapper = wrapperFor(world.layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      const sessionRef = (yield* world.regent.show(thread.id)).session.current as string;
      const hooks = hooksOf({ sessionRef, spec: { env: wrapper.env } });
      const first = yield* hooks.prompt("t1", "Where are we?");
      expect(first).toContain(BRIEF);
      expect(blocksIn([first])).toBe(1);
      yield* hooks.stop("t1", "Half way.");
      expect(yield* hooks.prompt("t2", "Go on.")).not.toContain(BRIEF);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["codex", "opencode"] as const)(
    "%s: the session's instructions have the brief, and the next Message keeps it",
    (harness) =>
      Effect.gen(function* () {
        const { thread, world } = yield* swappedTo(harness);
        yield* world.verbs.human.attach({ thread: { ref: thread.id } });
        const process = yield* world.processOf(world[harness], thread.id);
        expect(process.spec.seed).toContain(BRIEF);
        expect(process.spec.roleInstructions).toBe(LEAD_BLOCK);

        yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Take ticket 7." });
        yield* world.drain();
        expect(process.prompts).toHaveLength(1);
        expect(process.prompts[0]).toContain(BRIEF);
        expect(process.prompts[0]).toContain("Take ticket 7.");
      }).pipe(Effect.scoped),
  );
});

describe("a Codex Thread", () => {
  it.effect("opens its next prompt with the reminder after its driver reports compaction", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      })).thread;
      const leadProcess = yield* fixture.world.wake(fixture.world.pi, lead.id);
      yield* piTurn(leadProcess, "Ready.");
      const result = single(
        yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          task: "Port the parser.",
          overrides: { harness: "codex", model: "gpt-6-luna", effort: "low" },
          parent: { ref: lead.id },
        }),
      );
      const child = yield* fixture.world.processOf(fixture.world.codex, result.thread.id);
      expect(child.prompts).toHaveLength(1);
      yield* child.startTurn;
      yield* child.compact;
      yield* child.handled;
      yield* child.endTurn("interrupted", "Cut.");
      yield* child.handled;

      yield* fixture.world.verbs.human.send({
        to: { ref: result.thread.id },
        body: "How far along are you?",
      });
      yield* fixture.world.drain();
      expect(child.prompts).toHaveLength(2);
      expect(child.prompts[1]).toMatch(/^<regent-context>\n\[regent: Your context was compacted\./);
      expect(child.prompts[1]).toContain(`You are serving Request ${result.requestId}`);
      expect(child.prompts[1]).toContain("How far along are you?");
      // Only the next prompt carries it.
      yield* piTurn(child, "Half done.");
      yield* fixture.world.verbs.human.send({ to: { ref: result.thread.id }, body: "And now?" });
      yield* fixture.world.drain();
      expect(child.prompts).toHaveLength(3);
      expect(child.prompts[2]).not.toContain("<regent-context>");
    }).pipe(Effect.scoped),
  );
});

describe.each(["codex", "opencode"] as const)(
  "a %s Thread whose session holds its role, after compaction (#849)",
  (harness) => {
    const EDITED = LEAD_ROLE.replace("Lead the project.", "Lead gently.");
    const EDITED_BLOCK =
      '<regent-role name="lead">\nLead gently.\n\nDelegate each ticket.\n</regent-role>';

    /** A lead on `harness` serving a Request, whose turn ends after its context is compacted. */
    const compacted = (edit?: string) =>
      Effect.gen(function* () {
        const { world } = yield* setupCreate({ roles: { lead: LEAD_ROLE } });
        const { thread } = yield* world.verbs.human.create({
          where: { project: "alpha" },
          role: "lead",
          task: "Rename the module.",
          overrides: {
            harness,
            model: harness === "codex" ? "gpt-6-luna" : "openai/gpt-6-luna",
            effort: "low",
          },
        });
        const process = yield* world.processOf(world[harness], thread.id);
        expect(process.spec.roleInstructions).toBe(LEAD_BLOCK);
        if (edit !== undefined) world.writeRole("lead", edit);
        yield* process.startTurn;
        yield* process.compact;
        yield* process.handled;
        yield* world.drain();
        yield* process.endTurn("interrupted", "Cut.");
        yield* process.handled;
        yield* world.drain();
        return { world, thread, process };
      });

    /** The prompt `process` gets for the next Message: the reminder, then the Message. */
    const nextPrompt = (
      world: CreateFixture["world"],
      threadId: string,
      process: FakeProcess,
      count: number,
    ) =>
      Effect.gen(function* () {
        yield* world.verbs.human.send({ to: { ref: threadId }, body: "Carry on." });
        yield* world.drain();
        expect(process.prompts).toHaveLength(count);
        const prompt = process.prompts[count - 1]!;
        expect(prompt).toMatch(/^<regent-context>\n\[regent: Your context was compacted\./);
        expect(prompt).toContain("Rename the module.");
        return prompt;
      });

    it.effect("leaves the role out of the reminder, since the session has it", () =>
      Effect.gen(function* () {
        const { world, thread, process } = yield* compacted();
        expect(yield* nextPrompt(world, thread.id, process, 2)).not.toContain("<regent-role");
      }).pipe(Effect.scoped),
    );

    it.effect(
      harness === "codex"
        ? "puts a role edited since the process started in the reminder"
        : "puts a role edited since the process started in the session, not the reminder (#848)",
      () =>
        Effect.gen(function* () {
          const { world, thread, process } = yield* compacted(EDITED);
          const prompt = yield* nextPrompt(world, thread.id, process, 2);
          if (harness === "codex") {
            // Codex takes instructions only at launch: the reminder is how the edit arrives.
            expect(blocksIn([prompt])).toBe(1);
            expect(prompt).toContain(EDITED_BLOCK);
            expect(process.roleInstructions).toEqual([]);
          } else {
            // OpenCode's session gets the edit live before the prompt, so the reminder omits it.
            expect(prompt).not.toContain("<regent-role");
            expect(process.roleInstructions).toEqual([EDITED_BLOCK]);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("leaves out a role edited after the compaction, which a new process holds", () =>
      Effect.gen(function* () {
        const { world, thread, process } = yield* compacted();
        world.writeRole("lead", EDITED);
        yield* process.exit(0);
        yield* process.released;
        yield* world.drain();
        yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Carry on." });
        yield* world.drain();
        const next = world[harness].latest;
        expect(next).not.toBe(process);
        expect(next.spec.roleInstructions).toBe(EDITED_BLOCK);
        expect(next.prompts).toHaveLength(1);
        expect(next.prompts[0]).toMatch(
          /^<regent-context>\n\[regent: Your context was compacted\./,
        );
        expect(next.prompts[0]).not.toContain("<regent-role");
      }).pipe(Effect.scoped),
    );
  },
);

describe("a re-seeded lost session", () => {
  it.effect("on Codex, has its role in the new session's instructions alone (#844)", () =>
    Effect.gen(function* () {
      const { world } = yield* setupCreate({ roles: { lead: LEAD_ROLE } });
      const { human } = world.verbs;
      const { thread } = yield* human.create({
        where: { project: "alpha" },
        role: "lead",
        task: "Rename the module.",
        overrides: { harness: "codex", model: "gpt-6-luna", effort: "low" },
      });
      const first = yield* world.processOf(world.codex, thread.id);
      yield* piTurn(first, "Halfway.", "interrupted");
      yield* first.exit(0);
      yield* first.released;
      yield* world.drain();
      world.codex.loseSession(first.sessionRef);

      yield* human.send({ to: { ref: thread.id }, body: "Carry on." });
      yield* world.drain();
      const second = world.codex.latest;
      expect(second).not.toBe(first);
      expect(second.spec.roleInstructions).toBe(LEAD_BLOCK);
      expect(second.prompts[0]).toContain("could not be resumed");
      expect(second.prompts[0]).toContain("Carry on.");
      expect(second.prompts[0]).not.toContain("<regent-role");
    }).pipe(Effect.scoped),
  );

  it.effect("opens with the reminder, the whole task included, after the Thread's record", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      })).thread;
      const leadProcess = yield* fixture.world.wake(fixture.world.pi, lead.id);
      yield* piTurn(leadProcess, "Ready.");
      const result = single(
        yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          task: "Rename the module.",
          parent: { ref: lead.id },
        }),
      );
      const first = yield* fixture.world.processOf(fixture.world.pi, result.thread.id);
      expect(first.prompts).toHaveLength(1);
      yield* piTurn(first, "Halfway.", "interrupted");
      yield* first.exit(0);
      yield* first.released;
      yield* fixture.world.drain();
      expect((yield* fixture.regent.show(result.thread.id)).lease).toBeNull();
      fixture.world.pi.loseSession(first.sessionRef);

      yield* fixture.world.verbs.human.send({ to: { ref: result.thread.id }, body: "Carry on." });
      yield* fixture.world.drain();
      const processes = fixture.world.pi.processes.filter(
        (p) => p.spec.threadId === result.thread.id,
      );
      expect(processes).toHaveLength(2);
      const second = processes[1]!;
      expect(second.prompts).toHaveLength(1);
      const prompt = second.prompts[0]!;
      expect(prompt).toContain("could not be resumed");
      expect(prompt).toContain(`You are still serving Request ${result.requestId}`);
      expect(prompt.indexOf("</regent-record>")).toBeLessThan(prompt.indexOf("<regent-context>"));
      expect(prompt.indexOf("<regent-context>")).toBeLessThan(prompt.indexOf("Carry on."));
      expect((yield* fixture.regent.request(result.requestId!)).state).toBe("open");
    }).pipe(Effect.scoped),
  );
});

describe("Detach of a Thread that still serves a Request", () => {
  it.effect("after the user's turn sends exactly one continuation, whose turn then Replies", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        fake,
        world: { regent, verbs, drain, processOf, query },
      } = fixture;
      const { thread: lead, process: leadProcess } = yield* fixture.idleThread;
      const result = single(
        yield* verbs.human.create({
          where: { project: "alpha" },
          task: "Investigate.",
          parent: { ref: lead.id },
        }),
      );
      const first = yield* processOf(fake, result.thread.id);
      expect(first.prompts).toHaveLength(1);
      yield* piTurn(first, "Halfway.", "interrupted");
      const { pi, wrapper } = yield* fixture.attachRunning(result.thread.id);

      yield* pi.humanTypes;
      yield* pi.settles();
      expect((yield* regent.show(result.thread.id)).turnState).toBe("idle");
      yield* wrapper.exited();

      yield* drain();
      const processes = fake.processes.filter((p) => p.spec.threadId === result.thread.id);
      expect(processes).toHaveLength(2);
      const resumed = processes[1]!;
      expect(resumed.prompts).toHaveLength(1);
      expect(resumed.prompts[0]).toBe(
        `[regent: You are still serving Request ${result.requestId} from "${(yield* regent.show(lead.id)).name}"; finish it and end your turn. The human's turns in their TUI were not your Reply.]`,
      );
      yield* piTurn(resumed, "The cause is a race.");
      expect(resumed.prompts).toHaveLength(1);
      const request = yield* query("request.get", { requestId: result.requestId! });
      expect(request).toMatchObject({ state: "replied", outcome: "The cause is a race." });
      yield* drain();
      expect(leadProcess.prompts.length).toBeGreaterThanOrEqual(2);
      expect(leadProcess.prompts.at(-1)).toContain("The cause is a race.");
    }).pipe(Effect.scoped),
  );

  it.effect("sends none when the last turn was not the user's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        fake,
        world: { verbs, drain, processOf },
      } = fixture;
      const { thread: lead } = yield* fixture.idleThread;
      const result = single(
        yield* verbs.human.create({
          where: { project: "alpha" },
          task: "Investigate.",
          parent: { ref: lead.id },
        }),
      );
      const first = yield* processOf(fake, result.thread.id);
      expect(first.prompts).toHaveLength(1);
      yield* piTurn(first, "Halfway.", "interrupted");
      const { wrapper } = yield* fixture.attachRunning(result.thread.id);
      const detached = accepted(yield* wrapper.exited());
      expect(detached.result).toMatchObject({ outcome: "idle" });
      yield* drain();
      expect(fake.processes.filter((p) => p.spec.threadId === result.thread.id)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("Create guidance", () => {
  it("is in regent_create's description and the adapter instructions, by harness", () => {
    const claude = AgentLink.agentTools(CLAUDE_HARNESS.subagentTool);
    const pi = AgentLink.agentTools(PI_HARNESS.subagentTool);
    const describe_ = (tools: typeof claude) =>
      tools.find((tool) => tool.name === "regent_create")!.description;
    expect(describe_(claude)).toContain(
      "Use your harness's own subagent (Agent in the foreground)",
    );
    expect(describe_(claude)).toContain("Never start a background Agent; create a Thread instead.");
    expect(AgentLink.agentInstructions("Agent")).toContain("Never start a background Agent");
    expect(describe_(pi)).toContain("regent_create starts a subagent as a child Thread.");
    // A bare "use regent_create" read as a ban on `regent` in the shell (#278).
    const shell =
      "A `regent` command in your shell acts as your Thread too: run one when your task, role, or the human gives it.";
    expect(describe_(pi)).toContain(shell);
    expect(AgentLink.agentInstructions(undefined)).toContain(shell);
    const batchGuidance =
      "To hand several pieces of work out at once, give `regent_create` several targets; `wake: all` wakes you once with every Reply.";
    for (const text of [
      describe_(claude),
      describe_(pi),
      AgentLink.agentInstructions("Agent"),
      AgentLink.agentInstructions(undefined),
    ]) {
      expect(text).toContain(batchGuidance);
    }
  });
});
