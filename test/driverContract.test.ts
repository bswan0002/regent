/**
 * The driver contract (#295): what every driver does, whichever harness it runs, so the daemon's
 * turn and inbox logic is the same for each. Every row runs against every entry, through the
 * driver's interface, with the entry's adapter playing the harness (`driverContract.ts`).
 *
 * A harness's real difference is a fact on its entry, and has a row of its own. The fake driver
 * the daemon tests use runs the table made from a real driver's facts, so it cannot drift from
 * that driver. Each driver's own test file keeps only what no other harness does.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { ASK_REDIRECT, DriverError } from "../src/headless/Driver.ts";
import {
  CLAUDE_FACTS,
  CODEX_FACTS,
  delivering,
  type DriverEntry,
  OPENCODE_FACTS,
  PI_FACTS,
  type HarnessFacts,
  scriptFake,
  watchEvents,
} from "./driverContract.ts";
import { scriptClaude } from "./scriptedClaude.ts";
import { scriptPi } from "./scriptedPi.ts";
import { scriptCodex } from "./scriptedCodex.ts";
import { scriptOpenCode } from "./scriptedOpenCode.ts";

/** The fake driver with none of a harness's traits, as the daemon tests make it by default. */
const FAKE_DEFAULTS: HarnessFacts = {
  turnStartsOnPrompt: false,
  sharesProcess: false,
  liveSettings: ["model", "effort", "permissionMode"],
  redirectsChildQuestions: true,
  dropsQueuedPromptsOnInterrupt: false,
  promptId: undefined,
  answersWrites: false,
  liveRoleInstructions: false,
};

const ENTRIES: ReadonlyArray<DriverEntry> = [
  {
    name: "the Claude driver",
    facts: CLAUDE_FACTS,
    roleArgs: ["--effort", "high"],
    script: scriptClaude,
  },
  {
    name: "the fake driver as Claude",
    facts: CLAUDE_FACTS,
    roleArgs: ["--effort", "high"],
    script: scriptFake(CLAUDE_FACTS),
  },
  {
    name: "the Codex driver",
    facts: CODEX_FACTS,
    roleArgs: ["-c", "model_verbosity=low", "--enable", "unified_exec"],
    script: scriptCodex,
  },
  {
    name: "the fake driver as Codex",
    facts: CODEX_FACTS,
    roleArgs: ["-c", "model_verbosity=low"],
    script: scriptFake(CODEX_FACTS),
  },
  {
    name: "the OpenCode driver",
    facts: OPENCODE_FACTS,
    roleArgs: ["--log-level", "DEBUG"],
    script: scriptOpenCode,
  },
  {
    name: "the fake driver as OpenCode",
    facts: OPENCODE_FACTS,
    roleArgs: ["--log-level", "DEBUG"],
    script: scriptFake(OPENCODE_FACTS),
  },
  {
    name: "the pi driver",
    facts: PI_FACTS,
    roleArgs: ["--thinking", "high"],
    script: scriptPi,
  },
  {
    name: "the fake driver as pi",
    facts: PI_FACTS,
    roleArgs: ["--thinking", "high"],
    script: scriptFake(PI_FACTS),
  },
  {
    name: "the fake driver with no traits",
    facts: FAKE_DEFAULTS,
    roleArgs: ["--any", "arg"],
    script: scriptFake(FAKE_DEFAULTS),
  },
];

/** The prompt's ref as the harness names it when its turn ends. */
const refsOf = (sent: { readonly ref?: string }) => (sent.ref === undefined ? [] : [sent.ref]);

describe.each(ENTRIES)("$name", (entry) => {
  it.effect("runs a prompt to its turn's end", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      const events = yield* watchEvents(process);
      const sent = yield* process.prompt(delivering("Say hello."));
      expect(sent.disposition).toBe("started");
      expect((yield* driver.received(1)).prompts).toEqual(["Say hello."]);
      yield* driver.harness.beginTurn;
      yield* events.next("turn-started");
      const refs = refsOf(sent);
      yield* driver.harness.endTurn("Hello.", refs);
      const ended = yield* events.next("turn-ended");
      expect(ended).toMatchObject({ outcome: "completed", finalText: "Hello." });
      // A harness that names the prompts its turn consumed names this one.
      expect(ended.promptRefs ?? refs).toEqual(refs);
      yield* process.stop;
      const turns = (yield* events.all).filter(
        (event) => event.type === "turn-started" || event.type === "turn-ended",
      );
      expect(turns.map((event) => event.type)).toEqual(["turn-started", "turn-ended"]);
    }).pipe(Effect.scoped),
  );

  it.effect("launches with the model and the role's [launch] args, in a new session", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start({ model: "model-7", launchArgs: entry.roleArgs });
      expect(yield* driver.launched).toEqual({
        model: "model-7",
        resumed: undefined,
        roleArgs: entry.roleArgs,
      });
      expect(process.sessionRef).not.toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "with no model asked for, launches with none and reports the one the harness runs",
    () =>
      Effect.gen(function* () {
        const driver = yield* entry.script;
        // pi reports its model as `provider/id`.
        yield* driver.defaultModel("openai/model-9");
        const process = yield* driver.start({ model: undefined });
        const events = yield* watchEvents(process);
        expect((yield* driver.launched).model).toBeUndefined();
        expect(yield* events.next("model-reported")).toEqual({
          type: "model-reported",
          model: "openai/model-9",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("resumes a session that has a conversation", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      yield* driver.seedSession(driver.sessionRef);
      const process = yield* driver.start({ sessionRef: driver.sessionRef, mustResume: true });
      expect((yield* driver.launched).resumed).toBe(driver.sessionRef);
      expect(process.sessionRef).toBe(driver.sessionRef);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start a session with turns that is gone, as SessionLost", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      yield* driver.loseSession(driver.sessionRef);
      const lost = yield* Effect.flip(
        driver.start({ sessionRef: driver.sessionRef, mustResume: true }),
      );
      expect(lost).toMatchObject({ _tag: "SessionLost", sessionRef: driver.sessionRef });
      expect(lost._tag === "SessionLost" && lost.detail).toBeTruthy();
      // No file, so nothing says another writer might hold it.
      expect(lost._tag === "SessionLost" && lost.modifiedAt).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("steers the running turn, and reports when the harness reads the steer", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      const events = yield* watchEvents(process);
      yield* process.prompt(delivering("Work."));
      yield* driver.harness.beginTurn;
      yield* events.next("turn-started");

      const read = yield* process.steer(delivering("Change course."));
      expect(read.disposition).toBe("queued");
      expect(yield* driver.received(2)).toEqual({ prompts: ["Work."], steers: ["Change course."] });
      yield* driver.harness.readSteer(read.ref);
      expect(yield* events.next("steer-read")).toEqual({ type: "steer-read", ref: read.ref });
    }).pipe(Effect.scoped),
  );

  it.effect("records the send just before its write, and writes nothing when it is refused", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      const events = yield* watchEvents(process);
      const refused = Effect.fail(
        new DriverError({ operation: "record the send", detail: "the lease moved on" }),
      );
      const received = driver.received(0);
      type Received = Effect.Success<typeof received>;

      expect(yield* Effect.flip(process.prompt(delivering("Refused.", refused)))).toMatchObject({
        _tag: "DriverError",
        detail: "the lease moved on",
      });
      let beforePrompt: Received | undefined;
      yield* process.prompt(
        delivering(
          "Work.",
          received.pipe(
            Effect.map((seen) => {
              beforePrompt = seen;
            }),
          ),
        ),
      );
      expect(beforePrompt).toEqual({ prompts: [], steers: [] });
      // The harness got the prompt after the refused one, and never the refused one.
      expect((yield* driver.received(1)).prompts).toEqual(["Work."]);
      yield* driver.harness.beginTurn;
      yield* events.next("turn-started");

      expect(
        yield* Effect.flip(process.steer(delivering("Refused steer.", refused))),
      ).toMatchObject({ _tag: "DriverError", detail: "the lease moved on" });
      let beforeSteer: Received | undefined;
      yield* process.steer(
        delivering(
          "Change course.",
          received.pipe(
            Effect.map((seen) => {
              beforeSteer = seen;
            }),
          ),
        ),
      );
      expect(beforeSteer).toEqual({ prompts: ["Work."], steers: [] });
      expect(yield* driver.received(2)).toEqual({ prompts: ["Work."], steers: ["Change course."] });
    }).pipe(Effect.scoped),
  );

  it.effect(`takes an edited role in the session live: ${entry.facts.liveRoleInstructions}`, () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      expect(process.setRoleInstructions !== undefined).toBe(entry.facts.liveRoleInstructions);
    }).pipe(Effect.scoped),
  );

  it.effect(
    `reports a prompt or steer the harness refuses after its send as InputRefused, and keeps the process: ${entry.facts.answersWrites}`,
    () =>
      Effect.gen(function* () {
        const driver = yield* entry.script;
        const answers = driver.harness.answers;
        expect(answers !== undefined).toBe(entry.facts.answersWrites);
        if (answers === undefined) return;
        const process = yield* driver.start();
        const events = yield* watchEvents(process);
        let sends = 0;
        const recorded = Effect.sync(() => {
          sends++;
        });

        yield* answers.refuseNext;
        expect(yield* Effect.flip(process.prompt(delivering("Refused.", recorded)))).toMatchObject({
          _tag: "InputRefused",
        });
        expect(sends).toBe(1);
        const work = yield* process.prompt(delivering("Work."));
        expect(work.disposition).toBe("started");
        yield* driver.harness.beginTurn;
        yield* events.next("turn-started");

        yield* answers.refuseNext;
        expect(
          yield* Effect.flip(process.steer(delivering("Refused steer.", recorded))),
        ).toMatchObject({ _tag: "InputRefused" });
        expect(sends).toBe(2);
        yield* driver.harness.endTurn("Done.", refsOf(work));
        expect(yield* events.next("turn-ended")).toMatchObject({ outcome: "completed" });
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { case: "never answers", breaks: false },
    { case: "loses its transport", breaks: true },
  ])(
    `fails a prompt after its send, not as a refusal, when the harness $case: ${entry.facts.answersWrites}`,
    ({ breaks }) =>
      Effect.gen(function* () {
        const driver = yield* entry.script;
        const answers = driver.harness.answers;
        if (answers === undefined) return;
        const process = yield* driver.start();
        let sent = false;
        yield* answers.withholdNext;
        const writing = yield* process
          .prompt(
            delivering(
              "Unanswered.",
              Effect.sync(() => {
                sent = true;
              }),
            ),
          )
          .pipe(Effect.flip, Effect.forkScoped);
        yield* driver.received(1);
        // pi's RPC timeout, Codex's request deadline.
        yield* breaks ? driver.harness.exit(1) : TestClock.adjust("5 minutes");
        expect(yield* Fiber.join(writing)).toMatchObject({ _tag: "DriverError" });
        expect(sent).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    `records an id with each prompt and steer, rebuilt from the delivery id: ${entry.facts.promptId !== undefined}`,
    () =>
      Effect.gen(function* () {
        const { promptId } = entry.facts;
        const driver = yield* entry.script;
        const process = yield* driver.start();
        const events = yield* watchEvents(process);
        const work = delivering("Work.");
        const sent = yield* process.prompt(work);
        yield* driver.harness.beginTurn;
        yield* events.next("turn-started");
        const change = delivering("Change course.");
        const steered = yield* process.steer(change);
        yield* driver.received(2);
        expect(yield* driver.promptIds).toEqual(
          promptId === undefined ? [] : [promptId(work.deliveryId), promptId(change.deliveryId)],
        );
        // The Tracker matches the harness's events to the delivery by this same id.
        if (promptId !== undefined) {
          expect([sent.ref, steered.ref]).toEqual(yield* driver.promptIds);
        }
        yield* process.stop;

        // The id depends on the delivery alone: a later attempt, here in a later process,
        // carries the same one.
        const again = yield* driver.start();
        yield* again.prompt(work);
        yield* driver.received(1);
        expect(yield* driver.promptIds).toEqual(
          promptId === undefined ? [] : [promptId(work.deliveryId)],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("interrupts the running turn and keeps the process for the next prompt", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      const events = yield* watchEvents(process);
      yield* process.prompt(delivering("A long task."));
      yield* driver.harness.beginTurn;
      yield* events.next("turn-started");
      yield* process.interrupt;
      expect(yield* driver.interrupts).toBe(1);
      yield* driver.harness.endInterruptedTurn;
      expect(yield* events.next("turn-ended")).toMatchObject({ outcome: "interrupted" });

      const next = yield* process.prompt(delivering("Then this."));
      expect(next.disposition).toBe("started");
      yield* driver.harness.beginTurn;
      yield* driver.harness.endTurn("Done.", refsOf(next));
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "completed",
        finalText: "Done.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("stops an idle process without an interrupt, resolving once it has exited", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      const events = yield* watchEvents(process);
      const exit = yield* process.stop;
      expect(yield* process.exited).toEqual(exit);
      yield* events.all;
      expect(yield* driver.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("reports the process exiting by itself, and ends its events", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      const events = yield* watchEvents(process);
      yield* driver.harness.exit(3);
      const exit = yield* process.exited;
      expect(exit.code).toBe(3);
      yield* events.all;
      expect(yield* process.stop).toEqual(exit);
    }).pipe(Effect.scoped),
  );

  it.effect("answers a question in a Thread with no parent at once, and reports it", () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const lead = yield* driver.start();
      const leadEvents = yield* watchEvents(lead);
      expect(yield* driver.harness.ask("Which database?")).not.toBe(ASK_REDIRECT);
      // The question reaches the user, in the title or its detail.
      const reported = yield* leadEvents.next("dialog-cancelled");
      expect(`${reported.title}\n${reported.detail ?? ""}`).toContain("Which database?");
    }).pipe(Effect.scoped),
  );

  it.effect(`a prompt starts the turn: ${entry.facts.turnStartsOnPrompt}`, () =>
    Effect.gen(function* () {
      const driver = yield* entry.script;
      const process = yield* driver.start();
      const events = yield* watchEvents(process);
      yield* process.prompt(delivering("Work."));
      // The harness says nothing before the process stops.
      yield* process.stop;
      const started = (yield* events.all).some((event) => event.type === "turn-started");
      expect(started).toBe(entry.facts.turnStartsOnPrompt);
    }).pipe(Effect.scoped),
  );

  it.effect(
    `sends a child's own question to regent_ask: ${entry.facts.redirectsChildQuestions}`,
    () =>
      Effect.gen(function* () {
        const driver = yield* entry.script;
        const child = yield* driver.start({ hasParent: true });
        const events = yield* watchEvents(child);
        const answer = yield* driver.harness.ask("Which database?");
        expect(answer === ASK_REDIRECT).toBe(entry.facts.redirectsChildQuestions);
        yield* child.stop;
        // A question not sent to regent_ask is reported, so the user sees it.
        const reported = (yield* events.all).some((event) => event.type === "dialog-cancelled");
        expect(reported).toBe(!entry.facts.redirectsChildQuestions);
      }).pipe(Effect.scoped),
  );

  it.effect(
    `drops a prompt queued behind the turn it interrupts: ${entry.facts.dropsQueuedPromptsOnInterrupt}`,
    () =>
      Effect.gen(function* () {
        const driver = yield* entry.script;
        const process = yield* driver.start();
        const events = yield* watchEvents(process);
        yield* process.prompt(delivering("A long task."));
        yield* driver.harness.beginTurn;
        yield* events.next("turn-started");
        const queued = yield* process.prompt(delivering("Then this."));
        expect((yield* driver.received(2)).prompts).toEqual(["A long task.", "Then this."]);
        yield* process.interrupt;
        yield* driver.harness.endInterruptedTurn;
        yield* events.next("turn-ended");
        yield* process.stop;
        const dropped = (yield* events.all).filter((event) => event.type === "input-dropped");
        expect(dropped).toEqual(
          entry.facts.dropsQueuedPromptsOnInterrupt
            ? [{ type: "input-dropped", ref: queued.ref }]
            : [],
        );
      }).pipe(Effect.scoped),
  );

  it.effect(`shares its process with a TUI: ${entry.facts.sharesProcess}`, () =>
    Effect.gen(function* () {
      const process = yield* (yield* entry.script).start();
      expect(process.attachEndpoint !== undefined).toBe(entry.facts.sharesProcess);
      expect(process.setTuiAttached !== undefined).toBe(entry.facts.sharesProcess);
    }).pipe(Effect.scoped),
  );

  it.effect(
    `has applySettings when it changes a setting live: ${entry.facts.liveSettings.length > 0}`,
    () =>
      Effect.gen(function* () {
        const process = yield* (yield* entry.script).start();
        expect(process.applySettings !== undefined).toBe(entry.facts.liveSettings.length > 0);
      }).pipe(Effect.scoped),
  );

  const clearsLive = entry.facts.liveSettings.includes("clearEffort");
  it.effect(`clears an effort live: ${clearsLive}`, () =>
    Effect.gen(function* () {
      const process = yield* (yield* entry.script).start({ effort: "high" });
      const cleared = yield* Effect.exit(process.applySettings!({ effort: null }));
      expect(cleared._tag).toBe(clearsLive ? "Success" : "Failure");
    }).pipe(Effect.scoped),
  );
});
