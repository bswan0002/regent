/**
 * What only the Codex driver does, against a scripted app-server (`scriptedCodex.ts`) that speaks
 * Codex's JSON-RPC records in-process. The lifecycle every driver shares is in the driver
 * contract table (`driverContract.test.ts`); the socket, the process and its stop are in
 * `codexTransport.test.ts`.
 *
 * This file owns approval expiry for Codex: Codex settles a pending request itself at its
 * turn's end, and the driver reports it withdrawn. The daemon's side of a withdrawal is driven
 * through the fake driver in `approvals.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { CODEX_MCP_SERVER } from "../src/codex/CodexDriver.ts";
import { makeCodexHarness } from "../src/codex/harness.ts";
import { codexPolicy } from "../src/codex/policy.ts";
import type { ApprovalAnswer, DriverEvent, StartSpec } from "../src/headless/Driver.ts";
import { delivering, selecting, watchEvents } from "./driverContract.ts";
import { CODEX_ENV, scriptCodex } from "./scriptedCodex.ts";

const start = (spec: Partial<StartSpec> = {}) =>
  Effect.gen(function* () {
    const codex = yield* scriptCodex;
    const process = yield* codex.start({
      label: "alpha:one",
      model: "gpt-6-luna",
      effort: "low",
      permissionMode: "auto",
      ...spec,
    });
    const events = yield* watchEvents(process);
    return { codex, server: codex.server, process, events };
  });

/** A prompt's or steer's result: the Codex driver names every input it sends. */
const withRef = <A extends { readonly ref?: string }, E>(sent: Effect.Effect<A, E>) =>
  sent.pipe(
    Effect.map((result) => {
      if (result.ref === undefined) throw new Error("The Codex driver sent an input with no ref");
      return { ...result, ref: result.ref };
    }),
  );

const turnEvents = (events: ReadonlyArray<DriverEvent>) =>
  events.filter((event) => event.type !== "activity" && event.type !== "model-reported");

/** Rate-limit resets, in epoch seconds as Codex sends them. */
const SOON = 1_900_000_000;
const LATER = SOON + 3600;
const LATEST = LATER + 3600;

const USAGE_LIMIT = {
  message: "You've hit your usage limit.",
  codexErrorInfo: "usageLimitExceeded",
};

const COMMAND_APPROVAL = {
  itemId: "cmd-1",
  command: "rm -rf build",
  cwd: "/scripted/cwd",
  reason: "it deletes files",
};

describe("the Codex driver", () => {
  it.effect("starts a thread with regent's model, policy, instructions and adapter", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      expect(server.options.cwd).toBe("/scripted/cwd");
      expect(server.requests("initialize")[0]).toMatchObject({
        clientInfo: { name: "regent" },
        capabilities: { experimentalApi: true },
      });
      expect(server.requests("initialized")).toHaveLength(1);
      // The model and effort, the policy for `auto`, regent's instructions, its adapter with
      // the launch's credentials, and the token for the agent's shells, which Codex's default
      // shell policy drops (#234).
      expect(server.requests("thread/start")[0]).toMatchObject({
        model: "gpt-6-luna",
        cwd: "/scripted/cwd",
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandbox: "workspace-write",
        developerInstructions: expect.stringContaining("regent_send"),
        config: {
          model_reasoning_effort: "low",
          "shell_environment_policy.set.REGENT_THREAD": "thread-1",
          "shell_environment_policy.set.REGENT_TOKEN": "token-1",
          [`mcp_servers.${CODEX_MCP_SERVER}`]: {
            command: "/usr/bin/true",
            args: ["adapter"],
            env: { ...CODEX_ENV, REGENT_HEADLESS: "1" },
          },
        },
      });
      expect(process.sessionRef).toBe(server.threadId());
    }).pipe(Effect.scoped),
  );

  it.effect("gives the adapter the compile cache's variables, which Codex would drop (#931)", () =>
    Effect.gen(function* () {
      const cache = {
        XDG_CACHE_HOME: "/scripted/cache",
        TMPDIR: "/scripted/tmp",
        NODE_DISABLE_COMPILE_CACHE: "1",
      };
      const { server } = yield* start({ env: { ...cache, UNRELATED: "x" } });
      const config = server.requests("thread/start")[0]?.["config"] as Record<string, unknown>;
      expect(config[`mcp_servers.${CODEX_MCP_SERVER}`]).toMatchObject({
        env: { ...CODEX_ENV, ...cache, REGENT_HEADLESS: "1" },
      });
      expect(config[`mcp_servers.${CODEX_MCP_SERVER}`]).not.toHaveProperty("env.UNRELATED");
    }).pipe(Effect.scoped),
  );

  it.effect("adds what a TUI's first prompt would open with to the instructions (#851)", () =>
    Effect.gen(function* () {
      const codex = yield* scriptCodex;
      yield* codex.start({ model: "gpt-6-luna", permissionMode: "auto", seed: "The brief." });
      expect(codex.server.requests("thread/start")[0]).toMatchObject({
        developerInstructions: expect.stringMatching(/regent_send[^]*The brief\.$/),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("adds the role's instructions to regent's, on a resumed thread too (#844)", () =>
    Effect.gen(function* () {
      const roleInstructions = '<regent-role name="lead">\nLead.\n</regent-role>';
      const codex = yield* scriptCodex;
      const spec = { model: "gpt-6-luna", permissionMode: "auto", roleInstructions } as const;
      const first = yield* codex.start(spec);
      const expected = {
        developerInstructions: expect.stringMatching(/regent_send[^]*<regent-role name="lead">/),
      };
      expect(codex.server.requests("thread/start")[0]).toMatchObject(expected);
      yield* first.stop;
      yield* codex.start({ ...spec, sessionRef: first.sessionRef });
      expect(codex.server.requests("thread/resume")[0]).toMatchObject(expected);
    }).pipe(Effect.scoped),
  );

  it.effect("tags each prompt as regent's, with the model and effort on its turn", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const prompted = yield* withRef(process.prompt(delivering("hello")));
      expect(prompted).toMatchObject({
        disposition: "started",
        ref: expect.stringMatching(/^regent:/),
      });
      expect(server.requests("turn/start")[0]).toMatchObject({
        threadId: process.sessionRef,
        input: [{ type: "text", text: "hello" }],
        clientUserMessageId: prompted.ref,
        turnTrigger: "regent",
        model: "gpt-6-luna",
        effort: "low",
      });
      const turnId = yield* server.startTurn({ text: "hello", clientId: prompted.ref });
      yield* server.endTurn("completed", { text: "echo: hello" });
      yield* process.stop;
      expect((yield* events.all).filter((event) => event.type !== "model-reported")).toEqual([
        { type: "turn-started" },
        {
          type: "activity",
          activity: { kind: "text", nativeId: `a-${turnId}`, text: "echo: hello" },
        },
        {
          type: "turn-ended",
          outcome: "completed",
          finalText: "echo: hello",
          finalItemId: `a-${turnId}`,
          promptRefs: [prompted.ref],
        },
      ]);
    }).pipe(Effect.scoped),
  );

  describe("selected skills", () => {
    const file = (name: string) => `/skills/${name}/SKILL.md`;
    const item = (name: string, path = file(name)) => ({ type: "skill", name, path });
    const text = (said: string) => ({ type: "text", text: said, text_elements: [] });
    const withSkills = Effect.gen(function* () {
      const setup = yield* start();
      const skill = (name: string, path = file(name), enabled = true) => ({ name, path, enabled });
      setup.server.answer("skills/list", () => ({
        result: {
          data: [
            {
              skills: [
                skill("review"),
                skill("tdd"),
                skill("tdd", "/old/tdd/SKILL.md", false),
                skill("lint", "/a/SKILL.md"),
                skill("lint", "/b/SKILL.md"),
              ],
            },
          ],
        },
      }));
      return setup;
    });

    it.effect("go as Codex's own items beside the whole text, at once and queued", () =>
      Effect.gen(function* () {
        const { server, process } = yield* withSkills;
        const recorded: Array<string> = [];
        const started = yield* withRef(
          process.prompt({
            ...selecting("Use @tdd, then @review it with @tdd", "tdd", "review", "tdd"),
            handOver: (sent) => Effect.sync(() => void recorded.push(sent)),
          }),
        );
        const said = "Use $tdd, then $review it with $tdd";
        expect(server.requests("turn/start")[0]).toMatchObject({
          input: [text(said), item("tdd"), item("review")],
          clientUserMessageId: started.ref,
        });
        expect(recorded).toEqual([said]);
        yield* server.startTurn({ text: said, clientId: started.ref });
        yield* process.prompt(selecting("@review the diff", "review"));
        expect(server.requests("thread/queue/add")[0]?.["input"]).toEqual([
          text("$review the diff"),
          item("review"),
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("of one name are the file their author chose, or text when nothing says which", () =>
      Effect.gen(function* () {
        const { server, process } = yield* withSkills;
        const started = yield* withRef(
          process.prompt(selecting("@lint it", { name: "lint", path: "/b/SKILL.md" })),
        );
        expect(server.requests("turn/start")[0]?.["input"]).toEqual([
          text("$lint (`/b/SKILL.md`) it"),
          item("lint", "/b/SKILL.md"),
        ]);
        yield* server.startTurn({ text: "", clientId: started.ref });
        const gone = selecting("@lint it", { name: "lint", path: "/gone/SKILL.md" });
        // Selected when Codex had one of that name.
        for (const input of [selecting("@lint it", "lint"), gone]) yield* process.prompt(input);
        const queued = server.requests("thread/queue/add").map(({ input }) => input);
        expect(queued).toEqual([[text(selecting("@lint it", "lint").text)], [text(gone.text)]]);
      }).pipe(Effect.scoped),
    );

    it.effect("all go as text when Codex lacks one, and in a steer, with the files it gave", () =>
      Effect.gen(function* () {
        const { server, process } = yield* withSkills;
        const started = yield* withRef(
          process.prompt(selecting("@review, then @nope", "review", "nope")),
        );
        const first = server.requests("turn/start")[0]?.["input"];
        expect(first).toEqual([
          text(
            expect.stringMatching(/^`review`, then `nope`\n\n\[regent: .*Load each one/) as string,
          ),
        ]);
        yield* server.startTurn({ text: "", clientId: started.ref });
        // Codex takes a skill in `turn/steer` and loads nothing.
        yield* process.steer(selecting("@review the diff", "review"));
        expect(server.requests("turn/steer")[0]?.["input"]).toEqual([
          text(
            expect.stringContaining(
              "`review` the diff\n\n[regent: `review` (`/skills/review/SKILL.md`) above is a skill",
            ) as string,
          ),
        ]);
        expect(server.requests("turn/start")).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.effect("are not sent again as text when Codex does not take them", () =>
      Effect.gen(function* () {
        const { server, process } = yield* withSkills;
        server.answer("turn/start", () => ({ error: { code: -32600, message: "no" } }));
        const recorded: Array<string> = [];
        yield* Effect.flip(
          process.prompt({
            ...selecting("@review it", "review"),
            handOver: (sent) => Effect.sync(() => void recorded.push(sent)),
          }),
        );
        expect(recorded).toEqual(["$review it"]);
        expect(server.requests("turn/start")).toHaveLength(1);
        expect(server.requests("thread/queue/add")).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("wait for a turn that starts while their steer is recorded", () =>
      Effect.gen(function* () {
        const { server, process } = yield* withSkills;
        const started = yield* withRef(process.prompt(delivering("Work.")));
        yield* process.steer({
          ...selecting("@review it", "review"),
          handOver: () => server.startTurn({ text: "Work.", clientId: started.ref }),
        });
        expect(server.requests("turn/steer")).toEqual([]);
        expect(server.requests("thread/queue/add")[0]?.["input"]).toEqual([
          text("$review it"),
          item("review"),
        ]);
      }).pipe(Effect.scoped),
    );
  });

  it.effect("reports the model it passed as the one Codex runs (#245)", () =>
    Effect.gen(function* () {
      const { events } = yield* start();
      expect(yield* events.next("model-reported")).toEqual({
        type: "model-reported",
        model: "gpt-6-luna",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends no model when the Thread names none, so Codex runs its own (#245)", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start({ model: undefined, effort: undefined });
      expect(server.requests("thread/start")[0]).not.toHaveProperty("model");
      yield* withRef(process.prompt(delivering("hello")));
      expect(server.requests("turn/start")[0]).not.toHaveProperty("model");
      expect(server.requests("turn/start")[0]).not.toHaveProperty("effort");
    }).pipe(Effect.scoped),
  );

  it.effect("resumes the given thread with the model and policy passed again", () =>
    Effect.gen(function* () {
      const codex = yield* scriptCodex;
      yield* codex.seedSession("thread-old");
      const process = yield* codex.start({
        model: "gpt-6-luna",
        effort: "low",
        sessionRef: "thread-old",
        mustResume: true,
        permissionMode: "manual",
      });
      expect(process.sessionRef).toBe("thread-old");
      expect(codex.server.requests("thread/start")).toEqual([]);
      expect(codex.server.requests("thread/resume")[0]).toMatchObject({
        threadId: "thread-old",
        model: "gpt-6-luna",
        approvalPolicy: "untrusted",
        sandbox: "workspace-write",
        excludeTurns: true,
        config: { model_reasoning_effort: "low" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("starts a new thread when one without turns is gone", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start({ sessionRef: "missing" });
      expect(process.sessionRef).not.toBe("missing");
      expect(server.requests("thread/start")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("names Codex's writer lock when another session holds the thread", () =>
    Effect.gen(function* () {
      const codex = yield* scriptCodex;
      codex.servers.home.threads.add("locked");
      codex.servers.home.locked.add("locked");
      const failed = yield* Effect.flip(codex.start({ sessionRef: "locked", mustResume: true }));
      expect(failed).toMatchObject({ _tag: "DriverError" });
      expect(failed.message).toContain("another Codex session holds thread locked");
    }).pipe(Effect.scoped),
  );

  it.effect("queues a prompt in Codex's own queue while a turn runs, and Codex starts it", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("first")));
      const turnId = yield* server.startTurn({ text: "first", clientId: first.ref });
      yield* events.next("turn-started");

      const queued = yield* withRef(process.prompt(delivering("next one")));
      expect(queued.disposition).toBe("queued");
      expect(server.requests("thread/queue/add")[0]).toMatchObject({
        input: [{ text: "next one" }],
        clientUserMessageId: queued.ref,
      });
      const steered = yield* withRef(process.steer(delivering("go")));
      expect(server.requests("turn/steer")[0]).toMatchObject({
        expectedTurnId: turnId,
        clientUserMessageId: steered.ref,
        input: [{ text: "go" }],
      });
      yield* server.readInput("go", steered.ref);
      yield* server.endTurn("completed", { text: "echo: go" });
      // Codex starts the queued prompt by itself: still regent's turn, not the user's.
      const nextTurnId = yield* server.startTurn({ text: "next one", clientId: queued.ref });
      yield* server.endTurn("completed", { text: "echo: next one" });
      yield* process.stop;
      expect(turnEvents(yield* events.all)).toEqual([
        { type: "turn-started" },
        { type: "steer-read", ref: steered.ref },
        {
          type: "turn-ended",
          outcome: "completed",
          finalText: "echo: go",
          finalItemId: `a-${turnId}`,
          promptRefs: [first.ref, steered.ref],
        },
        { type: "turn-started" },
        {
          type: "turn-ended",
          outcome: "completed",
          finalText: "echo: next one",
          finalItemId: `a-${nextTurnId}`,
          promptRefs: [queued.ref],
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("steers into no turn by starting one", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      const steered = yield* withRef(process.steer(delivering("hello")));
      expect(steered.disposition).toBe("started");
      expect(server.requests("turn/steer")).toEqual([]);
      expect(server.requests("turn/start")[0]).toMatchObject({ clientUserMessageId: steered.ref });
    }).pipe(Effect.scoped),
  );

  it.effect("sends a steer as the next prompt when the turn ended first", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("first")));
      yield* server.startTurn({ text: "first", clientId: first.ref });
      yield* events.next("turn-started");
      server.answer("turn/steer", () => ({
        error: { code: -32600, message: "no active turn to steer" },
      }));
      const steered = yield* withRef(process.steer(delivering("late")));
      expect(steered.disposition).toBe("queued");
      expect(server.requests("thread/queue/add")[0]).toMatchObject({
        clientUserMessageId: steered.ref,
      });
    }).pipe(Effect.scoped),
  );

  // Codex 0.173.0 accepts a steer, and an interrupt before it echoes the steer loses it: the
  // steer is in no turn and not in the queue (Codex spike, mapping table: `steer`; #338).
  it.effect(
    "reports a steer the turn ended without reading as dropped, before the turn's end",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* start();
        const first = yield* withRef(process.prompt(delivering("work")));
        yield* server.startTurn({ text: "work", clientId: first.ref });
        yield* events.next("turn-started");
        const read = yield* withRef(process.steer(delivering("read this")));
        yield* server.readInput("read this", read.ref);
        const lost = yield* withRef(process.steer(delivering("lost")));
        expect(lost.disposition).toBe("queued");
        yield* process.interrupt;
        yield* server.endTurn("interrupted");
        // The next turn reads nothing of the lost steer, which is dropped once only.
        const next = yield* withRef(process.prompt(delivering("next")));
        const nextTurnId = yield* server.startTurn({ text: "next", clientId: next.ref });
        yield* server.endTurn("completed", { text: "done" });
        yield* process.stop;
        expect(turnEvents(yield* events.all)).toEqual([
          { type: "turn-started" },
          { type: "steer-read", ref: read.ref },
          { type: "input-dropped", ref: lost.ref },
          {
            type: "turn-ended",
            outcome: "interrupted",
            finalText: undefined,
            promptRefs: [first.ref, read.ref],
          },
          { type: "turn-started" },
          {
            type: "turn-ended",
            outcome: "completed",
            finalText: "done",
            finalItemId: `a-${nextTurnId}`,
            promptRefs: [next.ref],
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("reports a steer accepted after its turn ended unread as dropped", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("work")));
      const turnId = yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* events.next("turn-started");
      // Codex took the steer as the turn finished: its end reaches regent before the answer.
      server.answer("turn/steer", () =>
        server.endTurn("completed", { text: "done" }).pipe(Effect.as({ result: { turnId } })),
      );
      const lost = yield* withRef(process.steer(delivering("too late")));
      expect(lost.disposition).toBe("queued");
      yield* process.stop;
      expect(turnEvents(yield* events.all)).toEqual([
        { type: "turn-started" },
        {
          type: "turn-ended",
          outcome: "completed",
          finalText: "done",
          finalItemId: `a-${turnId}`,
          promptRefs: [first.ref],
        },
        { type: "input-dropped", ref: lost.ref },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "interrupts: drops regent's queued prompt, stops the turn, and cleans its background terminals",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* start();
        const first = yield* withRef(process.prompt(delivering("hang")));
        const turnId = yield* server.startTurn({ text: "hang", clientId: first.ref });
        server.terminals.add("cmd-1");
        yield* server.notify("item/started", {
          turnId,
          item: {
            type: "commandExecution",
            id: "cmd-1",
            command: "sleep 1000",
            status: "inProgress",
          },
        });
        expect(yield* events.next("activity")).toEqual({
          type: "activity",
          activity: {
            kind: "tool-started",
            toolId: "cmd-1",
            tool: "command",
            summary: "sleep 1000",
          },
        });
        const queued = yield* withRef(process.prompt(delivering("never runs")));
        expect(yield* process.pendingWork!).toBe(true);

        yield* process.interrupt;
        expect(server.requests("thread/queue/delete")).toEqual([
          { threadId: process.sessionRef, queuedSubmissionId: "q-1" },
        ]);
        expect(server.requests("turn/interrupt")).toEqual([
          { threadId: process.sessionRef, turnId },
        ]);
        expect(server.requests("thread/backgroundTerminals/clean")).toHaveLength(1);
        // Nothing left running, and the queued prompt never started a turn.
        expect(yield* process.pendingWork!).toBe(false);
        expect(server.requests("turn/start")).toHaveLength(1);
        // Codex can finish the turn `completed` after the interrupt: regent asked, so it was cut.
        yield* server.endTurn("completed");
        yield* process.stop;
        expect(turnEvents(yield* events.all)).toEqual([
          { type: "turn-started" },
          { type: "input-dropped", ref: queued.ref },
          {
            type: "turn-ended",
            outcome: "interrupted",
            finalText: undefined,
            promptRefs: [first.ref],
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("reports no pending work once the queue and the background terminals are empty", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      expect(yield* process.pendingWork!).toBe(false);
      server.terminals.add("cmd-1");
      expect(yield* process.pendingWork!).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("fails the interrupt when a background terminal survives the clean", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      const first = yield* withRef(process.prompt(delivering("stubborn")));
      yield* server.startTurn({ text: "stubborn", clientId: first.ref });
      server.terminals.add("cmd-1");
      server.stubborn = true;
      const failed = yield* Effect.flip(process.interrupt);
      expect(failed.message).toContain("background terminal(s) still run");
    }).pipe(Effect.scoped),
  );

  it.effect("an interrupt with no turn running only cleans background terminals", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      yield* process.interrupt;
      expect(server.requests("turn/interrupt")).toEqual([]);
      expect(server.requests("thread/backgroundTerminals/clean")).toHaveLength(1);
      // The next turn is not taken for an interrupted one.
      const next = yield* withRef(process.prompt(delivering("after")));
      yield* server.startTurn({ text: "after", clientId: next.ref });
      yield* server.endTurn("completed", { text: "done" });
      expect(yield* events.next("turn-ended")).toMatchObject({ outcome: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect("an interrupt while regent's turn is starting waits for its turn/started", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      const first = yield* withRef(process.prompt(delivering("work")));
      const interrupting = yield* Effect.forkChild(process.interrupt);
      const turnId = yield* server.startTurn({ text: "work", clientId: first.ref });
      expect(yield* server.untilSent("turn/interrupt")).toEqual([
        { threadId: process.sessionRef, turnId },
      ]);
      yield* Fiber.join(interrupting);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports a turn the user typed in a TUI as theirs, and one Codex started as its own",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* start();
        const first = yield* withRef(process.prompt(delivering("hello")));
        yield* server.startTurn({ text: "hello", clientId: first.ref });
        yield* server.endTurn("completed", { text: "hi" });
        // The user's input carries their TUI's client id.
        yield* server.startTurn({ text: "typed by the user", clientId: "tui-client-1" });
        yield* server.endTurn("completed", { text: "ok" });
        // Codex's own turn opens with no client's input.
        const own = yield* server.startTurn();
        yield* server.notify("item/started", {
          turnId: own,
          item: { type: "agentMessage", id: "a0", text: "" },
        });
        yield* server.endTurn("completed", { text: "background work done" });
        // One that ends before any item is Codex's own too.
        yield* server.startTurn();
        yield* server.endTurn("completed");
        yield* process.stop;
        const started = (yield* events.all).flatMap((event) =>
          event.type === "turn-started" ? [event.byHuman === true] : [],
        );
        expect(started).toEqual([false, true, false, false]);
      }).pipe(Effect.scoped),
  );

  it.effect("reports a failed turn with Codex's error", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("fail")));
      yield* server.startTurn({ text: "fail", clientId: first.ref });
      yield* server.endTurn("failed", { error: "model overloaded" });
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        detail: "model overloaded",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("ends a usage-limited turn with the exhausted windows' latest reset (#422)", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("work")));
      yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* server.notify("account/rateLimits/updated", {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: SOON },
          secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: LATER },
        },
      });
      // Sparse: the primary window stays as it was. A model's own limit is not the account's.
      yield* server.notify("account/rateLimits/updated", {
        rateLimits: { secondary: { usedPercent: 100, resetsAt: LATER } },
      });
      yield* server.notify("account/rateLimits/updated", {
        rateLimits: { limitId: "codex_other", primary: { usedPercent: 100, resetsAt: LATEST } },
      });
      yield* server.endTurn("failed", { error: USAGE_LIMIT });
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        detail: USAGE_LIMIT.message,
        failure: { class: "usage-limit", resetsAt: LATER * 1000, label: "usageLimitExceeded" },
      });
      expect(server.requests("account/rateLimits/read")).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("asks account/rateLimits/read for the reset when no window is exhausted", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      server.answer("account/rateLimits/read", () => ({
        result: {
          rateLimits: { limitId: "codex_other", primary: { usedPercent: 100, resetsAt: LATEST } },
          rateLimitsByLimitId: {
            codex: { limitId: "codex", primary: { usedPercent: 100, resetsAt: SOON } },
          },
        },
      }));
      const first = yield* withRef(process.prompt(delivering("work")));
      yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* server.notify("account/rateLimits/updated", {
        rateLimits: { limitId: "codex", primary: { usedPercent: 90, resetsAt: LATER } },
      });
      yield* server.endTurn("failed", { error: USAGE_LIMIT });
      expect((yield* events.next("turn-ended")).failure).toEqual({
        class: "usage-limit",
        resetsAt: SOON * 1000,
        label: "usageLimitExceeded",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("gives no reset when account/rateLimits/read has none either", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      // The scripted app-server answers the read with method not found.
      const first = yield* withRef(process.prompt(delivering("work")));
      yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* server.endTurn("failed", {
        error: {
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
        },
      });
      expect((yield* events.next("turn-ended")).failure).toEqual({
        class: "usage-limit",
        label: "responseTooManyFailedAttempts",
      });
      expect(server.requests("account/rateLimits/read")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the turn's end before what Codex does while the read is out", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const answered = yield* Deferred.make<void>();
      server.answer("account/rateLimits/read", () =>
        Deferred.await(answered).pipe(Effect.as({ result: { rateLimits: {} } })),
      );
      const first = yield* withRef(process.prompt(delivering("work")));
      yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* server.endTurn("failed", { error: USAGE_LIMIT });
      yield* server.untilSent("account/rateLimits/read");
      yield* server.startTurn();
      yield* server.endTurn("completed", { text: "done" });
      yield* Deferred.succeed(answered, undefined);
      yield* events.next("turn-ended");
      yield* events.next("turn-ended");
      yield* process.stop;
      expect(
        turnEvents(yield* events.all).map((event) =>
          event.type === "turn-ended" ? event.outcome : event.type,
        ),
      ).toEqual(["turn-started", "failed", "turn-started", "completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("classes a usage limit from depleted workspace credits as billing", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("work")));
      yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* server.notify("account/rateLimits/updated", {
        rateLimits: {
          primary: { usedPercent: 100, resetsAt: SOON },
          rateLimitReachedType: "workspace_member_credits_depleted",
        },
      });
      yield* server.endTurn("failed", { error: USAGE_LIMIT });
      expect((yield* events.next("turn-ended")).failure).toEqual({
        class: "billing",
        label: "workspace_member_credits_depleted",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("classes a failure that is not a limit without asking for a reset", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("work")));
      yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* server.endTurn("failed", {
        error: { message: "401 Unauthorized", codexErrorInfo: "unauthorized" },
      });
      expect((yield* events.next("turn-ended")).failure).toEqual({
        class: "credentials",
        label: "unauthorized",
      });
      expect(server.requests("account/rateLimits/read")).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores an error Codex will retry, and classes one it gave up on (#422)", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("work")));
      const turnId = yield* server.startTurn({ text: "work", clientId: first.ref });
      yield* server.notify("error", {
        turnId,
        willRetry: true,
        error: { message: "Reconnecting... 1/5", codexErrorInfo: "usageLimitExceeded" },
      });
      yield* server.endTurn("completed", { text: "done" });
      const completed = yield* events.next("turn-ended");
      expect(completed.outcome).toBe("completed");
      expect(completed.failure).toBeUndefined();

      // A turn whose own error names no class takes it from the error Codex gave up on.
      const second = yield* withRef(process.prompt(delivering("more")));
      const secondTurn = yield* server.startTurn({ text: "more", clientId: second.ref });
      yield* server.notify("error", {
        turnId: secondTurn,
        willRetry: false,
        error: { message: "context window exceeded", codexErrorInfo: "contextWindowExceeded" },
      });
      yield* server.endTurn("failed");
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        detail: "context window exceeded",
        failure: { class: "thread", label: "contextWindowExceeded" },
      });
      expect(server.requests("account/rateLimits/read")).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "streams only the active thread's assistant items and keeps a shared turn's identity",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* start();
        yield* process.setTuiAttached!(true);
        const turnId = yield* server.startTurn({ text: "Work.", clientId: "native-tui" });
        expect(yield* events.next("turn-started")).toEqual({ type: "turn-started", byHuman: true });
        const delta = { turnId, itemId: "a1", delta: "private" };
        yield* server.notify("item/agentMessage/delta", { ...delta, threadId: "subagent" });
        yield* server.notify("item/agentMessage/delta", { ...delta, turnId: "stale" });
        yield* server.notify("item/reasoning/textDelta", delta);
        yield* server.notify("item/commandExecution/outputDelta", delta);
        yield* server.notify("item/agentMessage/delta", { ...delta, delta: "Check" });
        expect(yield* events.next("text-delta")).toEqual({
          type: "text-delta",
          nativeId: "a1",
          text: "Check",
        });
        const command = { type: "commandExecution", id: "cmd-2", command: "ls" };
        yield* server.notify("item/started", { turnId, item: command });
        yield* server.notify("item/agentMessage/delta", { ...delta, delta: "." });
        yield* server.notify("item/completed", {
          turnId,
          item: { type: "agentMessage", id: "a1", text: "Check." },
        });
        yield* server.notify("item/completed", {
          turnId,
          item: { ...command, status: "completed" },
        });
        yield* server.notify("item/completed", {
          turnId: "stale",
          item: { type: "agentMessage", id: "b1", text: "stale" },
        });
        yield* server.endTurn("completed");
        expect(yield* events.next("turn-ended")).toMatchObject({
          finalText: "Check.",
          finalItemId: "a1",
        });
        yield* server.notify("item/agentMessage/delta", delta);
        yield* process.stop;
        expect(
          (yield* events.all).filter((e) => e.type === "text-delta" || e.type === "activity"),
        ).toEqual([
          { type: "text-delta", nativeId: "a1", text: "Check" },
          {
            type: "activity",
            activity: { kind: "tool-started", toolId: "cmd-2", tool: "command", summary: "ls" },
          },
          { type: "text-delta", nativeId: "a1", text: "." },
          { type: "activity", activity: { kind: "text", nativeId: "a1", text: "Check." } },
          {
            type: "activity",
            activity: { kind: "tool-ended", toolId: "cmd-2", tool: "command", isError: false },
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "retracts hidden answers without recording their text or promoting an earlier comment",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* start();
        const turnId = yield* server.startTurn({ text: "Work.", clientId: "native" });
        const item = { type: "agentMessage", text: "private" };
        const block = { moderated: false, display: { mode: "block", version: 1 } };
        yield* server.notify("item/completed", {
          turnId,
          item: {
            ...item,
            id: "note",
            text: "Checking",
            moderation: {
              moderated: false,
              display: { mode: "show", version: 1, trustedContacts: "skip" },
            },
          },
        });
        yield* server.notify("item/agentMessage/delta", { turnId, itemId: "a1", delta: "draft" });
        yield* server.notify("item/completed", {
          turnId,
          item: {
            ...item,
            id: "a1",
            moderation: { moderated: false, display: { mode: "hide", version: 1 } },
          },
        });
        yield* server.notify("item/agentMessage/delta", { turnId, itemId: "a1", delta: "late" });
        yield* server.notify("item/completed", {
          turnId,
          item: { ...item, id: "a2", moderation: { moderated: true, display: null } },
        });
        yield* server.notify("item/started", {
          turnId,
          item: { ...item, id: "a3", moderation: block },
        });
        yield* server.notify("item/agentMessage/delta", { turnId, itemId: "a3", delta: "private" });
        yield* server.notify("item/completed", { turnId, item: { ...item, id: "a3" } });
        yield* server.endTurn("completed");
        expect(yield* events.next("turn-ended")).toMatchObject({
          outcome: "completed",
          finalText: undefined,
        });
        yield* process.stop;
        expect(
          (yield* events.all).filter((e) => e.type === "text-delta" || e.type === "activity"),
        ).toEqual([
          { type: "activity", activity: { kind: "text", nativeId: "note", text: "Checking" } },
          { type: "text-delta", nativeId: "a1", text: "draft" },
          ...["a1", "a2", "a3"].map((nativeId) => ({
            type: "activity",
            activity: { kind: "text", nativeId, hidden: true, text: "" },
          })),
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("reports compaction, and ignores what Codex says about another thread", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      const first = yield* withRef(process.prompt(delivering("work")));
      const turnId = yield* server.startTurn({ text: "work", clientId: first.ref });
      // A subagent's thread.
      yield* server.notify("item/completed", {
        threadId: "thread-subagent",
        turnId,
        item: { type: "contextCompaction", id: "c0" },
      });
      yield* server.notify("item/completed", {
        turnId,
        item: { type: "contextCompaction", id: "c1" },
      });
      yield* events.next("context-compacted");
      yield* process.stop;
      expect(
        (yield* events.all).filter((event) => event.type === "context-compacted"),
      ).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("holds a command approval until the user answers it", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start({ permissionMode: "manual" });
      const first = yield* withRef(process.prompt(delivering("approve")));
      yield* server.startTurn({ text: "approve", clientId: first.ref });
      const id = yield* server.ask("item/commandExecution/requestApproval", COMMAND_APPROVAL);
      const { request } = yield* events.next("approval-requested");
      expect(request).toEqual({
        requestId: String(id),
        tool: "command",
        input: { command: "rm -rf build", cwd: "/scripted/cwd" },
        suggestions: [],
        title: "Codex wants to run: rm -rf build",
        reason: "it deletes files",
      });
      expect(
        yield* process.answerApproval!(request.requestId, { decision: "allow", scope: "session" }),
      ).toBe(true);
      expect((yield* server.answerOf(id))["result"]).toEqual({ decision: "acceptForSession" });
      // Answered once: a second answer finds nothing pending.
      expect(yield* process.answerApproval!(request.requestId, { decision: "deny" })).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect.each<{
    readonly name: string;
    readonly method: string;
    readonly params: Record<string, unknown>;
    readonly answer: ApprovalAnswer;
    readonly request: Record<string, unknown>;
    readonly reply: unknown;
  }>([
    {
      name: "a command, allowed once",
      method: "item/commandExecution/requestApproval",
      params: { itemId: "cmd-1", command: "ls" },
      answer: { decision: "allow", scope: "once" },
      request: { tool: "command", title: "Codex wants to run: ls" },
      reply: { decision: "accept" },
    },
    {
      name: "a file change, denied",
      method: "item/fileChange/requestApproval",
      params: { itemId: "fc-1", grantRoot: "/etc" },
      answer: { decision: "deny" },
      request: {
        tool: "fileChange",
        input: { files: ["a.ts", "b.ts"], grantRoot: "/etc" },
        title: "Codex wants to change a.ts, b.ts",
        blockedPath: "/etc",
      },
      reply: { decision: "decline" },
    },
    {
      name: "more permissions, allowed for the session",
      method: "item/permissions/requestApproval",
      params: { permissions: { network: { enabled: true }, fileSystem: null, other: 1 } },
      answer: { decision: "allow", scope: "session" },
      request: { tool: "permissions", title: "Codex asks for more permissions" },
      reply: { permissions: { network: { enabled: true } }, scope: "session" },
    },
    {
      name: "more permissions, denied",
      method: "item/permissions/requestApproval",
      params: { permissions: { network: { enabled: true } } },
      answer: { decision: "deny" },
      request: { tool: "permissions" },
      reply: { permissions: {}, scope: "turn" },
    },
  ])("asks the user about $name, and answers Codex in its own terms", (row) =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start({ permissionMode: "manual" });
      const first = yield* withRef(process.prompt(delivering("work")));
      const turnId = yield* server.startTurn({ text: "work", clientId: first.ref });
      // A file change names its paths on its item, before it asks.
      yield* server.notify("item/started", {
        turnId,
        item: { type: "fileChange", id: "fc-1", changes: [{ path: "a.ts" }, { path: "b.ts" }] },
      });
      const id = yield* server.ask(row.method, row.params);
      const { request } = yield* events.next("approval-requested");
      expect(request).toMatchObject(row.request);
      yield* process.answerApproval!(request.requestId, row.answer);
      expect((yield* server.answerOf(id))["result"]).toEqual(row.reply);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports an approval withdrawn when Codex settles it, as it does when a turn ends",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* start({ permissionMode: "manual" });
        const first = yield* withRef(process.prompt(delivering("approve")));
        yield* server.startTurn({ text: "approve", clientId: first.ref });
        const id = yield* server.ask("item/commandExecution/requestApproval", COMMAND_APPROVAL);
        const { request } = yield* events.next("approval-requested");
        yield* server.settle(id);
        yield* server.endTurn("interrupted");
        expect(yield* events.next("approval-withdrawn")).toEqual({
          type: "approval-withdrawn",
          requestId: request.requestId,
        });
        expect(yield* events.next("turn-ended")).toMatchObject({ outcome: "interrupted" });
        // Nothing is left for the user to answer.
        expect(
          yield* process.answerApproval!(request.requestId, { decision: "allow", scope: "once" }),
        ).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("cancels an MCP elicitation so headless Codex never hangs, and reports it", () =>
    Effect.gen(function* () {
      const { server, events } = yield* start();
      const id = yield* server.ask("mcpServer/elicitation/request", {
        serverName: "docs",
        mode: "form",
        message: "Which page?",
      });
      expect((yield* server.answerOf(id))["result"]).toEqual({
        action: "cancel",
        content: null,
        _meta: null,
      });
      expect(yield* events.next("dialog-cancelled")).toEqual({
        type: "dialog-cancelled",
        method: "mcpServer/elicitation/request",
        title: "docs asked: Which page?",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "answers request_user_input empty and reports it titled by its first question, for a Thread with no parent",
    () =>
      Effect.gen(function* () {
        const { server, events } = yield* start();
        const id = yield* server.ask("item/tool/requestUserInput", {
          itemId: "input-1",
          questions: [
            { id: "branch", header: "Branch", question: "Which branch?" },
            { id: "tests", header: "Tests", question: "Run the tests?" },
          ],
        });
        expect((yield* server.answerOf(id))["result"]).toEqual({ answers: {} });
        expect(yield* events.next("dialog-cancelled")).toEqual({
          type: "dialog-cancelled",
          method: "item/tool/requestUserInput",
          title: "Which branch?",
          detail: "Which branch?\nRun the tests?",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("answers a request Codex does not send with method not found", () =>
    Effect.gen(function* () {
      const { server } = yield* start();
      const id = yield* server.ask("item/tool/call", { tool: "x" });
      expect((yield* server.answerOf(id))["error"]).toMatchObject({ code: -32601 });
    }).pipe(Effect.scoped),
  );
});

describe("the Codex driver with a TUI attached (#60)", () => {
  it("opens the TUI as a second client of the app-server, with the Thread's model", () => {
    const harness = makeCodexHarness({ command: "/bin/codex" });
    expect(harness.attach!.style).toBe("shared");
    expect(
      harness.attach!.command({
        cwd: "/work",
        model: "gpt-6-luna",
        effort: "low",
        permissionMode: "auto",
        sessionRef: "019a-thread",
        launchArgs: ["--enable", "x"],
        endpoint: "unix:///tmp/rgnt-x/s.sock",
      }),
    ).toEqual({
      command: "/bin/codex",
      args: [
        "resume",
        "019a-thread",
        "--remote",
        "unix:///tmp/rgnt-x/s.sock",
        "-C",
        "/work",
        "-m",
        "gpt-6-luna",
        "-c",
        "model_reasoning_effort=low",
        "-c",
        "check_for_update_on_startup=false",
      ],
    });
    // A Thread with no model yet joins on Codex's own (#245).
    expect(
      harness.attach!.command({
        cwd: "/work",
        model: undefined,
        permissionMode: "auto",
        sessionRef: "019a-thread",
        launchArgs: [],
        endpoint: "unix:///tmp/rgnt-x/s.sock",
      }).args,
    ).not.toContain("-m");
  });

  it.effect("names the thread, which persists a new one so a TUI can resume it", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      expect(server.requests("thread/name/set")).toEqual([
        { threadId: process.sessionRef, name: "regent alpha:one" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("starts even when Codex cannot name the thread", () =>
    Effect.gen(function* () {
      const codex = yield* scriptCodex;
      codex.servers.home.answers.set("thread/name/set", () => ({
        error: { code: -32603, message: "rollout write failed" },
      }));
      const process = yield* codex.start({ label: "alpha:one" });
      expect(codex.server.requests("thread/name/set")).toHaveLength(1);
      expect(process.sessionRef).toBe(codex.server.threadId());
    }).pipe(Effect.scoped),
  );

  it.effect("gives the TUI its endpoint: the app-server's socket", () =>
    Effect.gen(function* () {
      const { process } = yield* start();
      expect(process.attachEndpoint).toBe("unix:///scripted-codex/s.sock");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves an approval to the TUI, which answers it, and reports nothing", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start({ permissionMode: "manual" });
      yield* process.setTuiAttached!(true);
      const first = yield* withRef(process.prompt(delivering("approve")));
      yield* server.startTurn({ text: "approve", clientId: first.ref });
      const id = yield* server.ask("item/commandExecution/requestApproval", COMMAND_APPROVAL);
      // The TUI answered: Codex tells every client the request is settled.
      yield* server.settle(id);
      yield* server.endTurn("completed", { text: "approved in the TUI" });
      yield* process.stop;
      expect(turnEvents(yield* events.all).map((event) => event.type)).toEqual([
        "turn-started",
        "turn-ended",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports an approval the TUI left unanswered once the TUI leaves", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start({ permissionMode: "manual" });
      yield* process.setTuiAttached!(true);
      const id = yield* server.ask("item/commandExecution/requestApproval", COMMAND_APPROVAL);
      // A round trip after the request: it reached the driver before this reply.
      yield* process.pendingWork!;
      yield* process.setTuiAttached!(false);
      const { request } = yield* events.next("approval-requested");
      expect(yield* process.answerApproval!(request.requestId, { decision: "deny" })).toBe(true);
      expect((yield* server.answerOf(id))["result"]).toEqual({ decision: "decline" });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a dialog to the TUI, and cancels it once the TUI leaves", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      yield* process.setTuiAttached!(true);
      const id = yield* server.ask("mcpServer/elicitation/request", {
        serverName: "docs",
        message: "Which page?",
      });
      yield* process.pendingWork!;
      yield* process.setTuiAttached!(false);
      expect((yield* server.answerOf(id))["result"]).toMatchObject({ action: "cancel" });
      yield* events.next("dialog-cancelled");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports a turn interrupted without regent asking, with a TUI on it, as the user's stop",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* start();
        yield* process.setTuiAttached!(true);
        const first = yield* withRef(process.prompt(delivering("work")));
        yield* server.startTurn({ text: "work", clientId: first.ref });
        // The user's Esc in the TUI.
        yield* server.endTurn("interrupted");
        expect(yield* events.next("turn-ended")).toMatchObject({
          outcome: "interrupted",
          byHuman: true,
        });

        const second = yield* withRef(process.prompt(delivering("more")));
        yield* server.startTurn({ text: "more", clientId: second.ref });
        yield* process.interrupt;
        yield* server.endTurn("interrupted");
        const regents = yield* events.next("turn-ended");
        expect(regents).toMatchObject({ outcome: "interrupted" });
        expect(regents).not.toHaveProperty("byHuman");
      }).pipe(Effect.scoped),
  );
});

describe("Codex permission modes and models", () => {
  it("maps every permission mode to an approval policy, sandbox, and reviewer", () => {
    expect(codexPolicy("auto")).toEqual({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      approvalsReviewer: "auto_review",
    });
    // An approval never widens the sandbox, so `manual` keeps workspace writes.
    expect(codexPolicy("manual")).toEqual({
      approvalPolicy: "untrusted",
      sandbox: "workspace-write",
      approvalsReviewer: "user",
    });
    expect(codexPolicy("acceptEdits").approvalsReviewer).toBe("user");
    expect(codexPolicy("plan").sandbox).toBe("read-only");
    expect(codexPolicy("dontAsk").approvalPolicy).toBe("never");
    expect(codexPolicy("bypassPermissions").sandbox).toBe("danger-full-access");
  });
});

describe("the Codex driver's effort (#808)", () => {
  it.effect("passes a new effort from `regent set` on the next turn/start", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      yield* process.applySettings!({ effort: "xhigh" });
      yield* withRef(process.prompt(delivering("hello")));
      expect(server.requests("turn/start")[0]).toMatchObject({ effort: "xhigh" });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a cleared effort or a new model live, so the Supervisor restarts it", () =>
    Effect.gen(function* () {
      const { process } = yield* start();
      const cleared = yield* Effect.flip(process.applySettings!({ effort: null }));
      expect(cleared.detail).toBe("a cleared effort takes a new launch");
      const model = yield* Effect.flip(process.applySettings!({ model: "gpt-6", effort: "high" }));
      expect(model.detail).toBe("model takes a new launch");
    }).pipe(Effect.scoped),
  );
});
