/**
 * Which delivery each thing pi reports belongs to (#900), through the pi driver on a scripted pi.
 * pi's echoes and cleared queues name no delivery, and it rewrites a skill command, so each test
 * plays one order of events that text alone would get wrong.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { DriverEvent, PromptInput } from "../src/headless/Driver.ts";
import { delivering, selecting, watchEvents } from "./driverContract.ts";
import { scriptPi } from "./scriptedPi.ts";

const REVIEW = "Read the diff.\n\n</skill>\n\nthe diff";

/** A pi whose turn is running on `Work.`, its echo already read. */
const running = Effect.gen(function* () {
  const started = yield* opening("Work.");
  yield* started.scripted.harness.beginTurn;
  yield* tick;
  return started;
});

/** A pi that accepted a first prompt and has not echoed it. */
const opening = (text: string) =>
  Effect.gen(function* () {
    const scripted = yield* scriptPi;
    const process = yield* scripted.start();
    const { pi } = scripted;
    pi.skills.set("review", REVIEW);
    const events = yield* watchEvents(process);
    const opener = delivering(text);
    yield* process.prompt(opener);
    yield* tick;
    /** Ends pi, and gives what the driver said of each input, in order. */
    const told = Effect.gen(function* () {
      yield* pi.exit(0);
      return (yield* events.all).filter(
        (event) =>
          event.type === "steer-read" ||
          event.type === "input-dropped" ||
          event.type === "input-evidence",
      );
    });
    return { scripted, process, pi, opener, told };
  });

/** Real time passes between sends, as it does between two of regent's. */
const tick = TestClock.adjust(10);

const evidence = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((event) => (event.type === "input-evidence" ? [event.deliveryId] : []));
const steersRead = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((event) => (event.type === "steer-read" ? [event.ref] : []));
const dropped = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((event) => (event.type === "input-dropped" ? [event.ref] : []));

const skill = (args: string): PromptInput => selecting(`@review ${args}`, "review");

describe("pi's inputs", () => {
  it.effect("sends a selected skill as pi's command, and records the text it sent", () =>
    Effect.gen(function* () {
      const { process, pi } = yield* running;
      const recorded: Array<string> = [];
      yield* process.steer({
        ...skill("the diff"),
        handOver: (sent) => Effect.sync(() => void recorded.push(sent)),
      });
      expect(pi.commands.at(-1)).toMatchObject({ message: "/skill:review the diff" });
      expect(recorded).toEqual(["/skill:review the diff"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads a steer pi expanded as that steer, and says which skill loaded", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      const steer = skill("the diff");
      const { ref } = yield* process.steer(steer);
      yield* pi.take("steering");
      const events = yield* told;
      expect(steersRead(events)).toEqual([ref]);
      expect(events.at(-2)).toEqual({
        type: "input-evidence",
        deliveryId: steer.deliveryId,
        inputId: "pi:20",
        skillLoaded: "review",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends a skill pi does not list as text, and does not say it loaded", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      pi.skills.clear();
      const asked = skill("the diff");
      const { ref } = yield* process.steer(asked);
      expect(pi.commands.at(-1)).toMatchObject({ message: asked.text });
      yield* pi.take("steering");
      const events = yield* told;
      expect(steersRead(events)).toEqual([ref]);
      expect(events.some((event) => "skillLoaded" in event)).toBe(false);
    }).pipe(Effect.scoped),
  );

  // pi expands only a command that opens a prompt, and tells its model of no user-only skill.
  it.effect("sends any other selection whole as text, with the files pi gives", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      pi.skills.set("tdd", "Test first.");
      const steer = selecting("@review it, then @tdd the fix", "review", "tdd");
      const { ref } = yield* process.steer(steer);
      yield* process.prompt(selecting("Use @tdd here", "tdd"));
      const sent = pi.commands.filter((command) => command["type"] === "prompt");
      expect(sent.slice(-2).map((command) => command["message"])).toEqual([
        expect.stringMatching(
          /^`review` it, then `tdd` the fix\n\n\[regent: `review` \(`\/skills\/review\/SKILL\.md`\), `tdd` \(`\/skills\/tdd\/SKILL\.md`\) above are skills/,
        ),
        expect.stringMatching(
          /^Use `tdd` here\n\n\[regent: `tdd` \(`\/skills\/tdd\/SKILL\.md`\) above/,
        ),
      ]);
      yield* pi.take("steering");
      const events = yield* told;
      expect(steersRead(events)).toEqual([ref]);
      expect(evidence(events)).toContain(steer.deliveryId);
      expect(events.some((event) => "skillLoaded" in event)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a skill whose name has a space as text, not as another skill's command", () =>
    Effect.gen(function* () {
      const { process, pi } = yield* running;
      pi.skills.set("review docs", "Read the docs.");
      yield* process.steer(selecting("@review docs now", "review docs"));
      expect(pi.commands.at(-1)).toMatchObject({
        message: expect.stringMatching(/^`review docs` now\n\n\[regent: `review docs` \(/),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not take one skill's echo for another with different arguments", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      yield* process.steer(skill("the docs"));
      yield* tick;
      const second = yield* process.steer(skill("the diff"));
      pi.queue.steering.shift();
      yield* pi.take("steering");
      expect(steersRead(yield* told)).toEqual([second.ref]);
    }).pipe(Effect.scoped),
  );

  it.effect("tells a steer from an identical opening prompt that pi echoes late", () =>
    Effect.gen(function* () {
      const { scripted, process, pi, opener, told } = yield* opening("Go on.");
      pi.state.isStreaming = true;
      const steer = delivering("Go on.");
      const { ref } = yield* process.steer(steer);
      yield* scripted.harness.beginTurn;
      yield* pi.take("steering");
      const events = yield* told;
      expect(evidence(events)).toEqual([opener.deliveryId, steer.deliveryId]);
      expect(steersRead(events)).toEqual([ref]);
      expect(events.at(-1)?.type).toBe("steer-read");
    }).pipe(Effect.scoped),
  );

  it.effect("tells identical steers and follow-ups apart by when pi created each", () =>
    Effect.gen(function* () {
      const { process, pi, opener, told } = yield* running;
      const followUp = delivering("Again.");
      yield* process.prompt(followUp);
      yield* tick;
      const steer = delivering("Again.");
      const { ref } = yield* process.steer(steer);
      yield* tick;
      yield* pi.take("followUp");
      yield* pi.take("steering");
      const events = yield* told;
      expect(evidence(events)).toEqual([opener.deliveryId, followUp.deliveryId, steer.deliveryId]);
      expect(steersRead(events)).toEqual([ref]);
    }).pipe(Effect.scoped),
  );

  it.effect("names neither when nothing tells an identical steer from a follow-up", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      pi.undated = true;
      yield* process.prompt(delivering("Again."));
      yield* process.steer(delivering("Again."));
      yield* pi.take("followUp");
      yield* pi.take("steering");
      expect(steersRead(yield* told)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads a steer that pi echoes before the send's answer", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      pi.nextPrompt = "withheld";
      yield* Effect.forkChild(process.steer(delivering("Never answered.")).pipe(Effect.ignore));
      yield* pi.next("prompt").pipe(Effect.andThen(pi.next("prompt")));
      yield* pi.write({
        type: "message_start",
        message: { role: "user", content: "Never answered.", timestamp: 20 },
      });
      expect(steersRead(yield* told)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not give a steer's echo to an identical opener whose own echo was rewritten",
    () =>
      Effect.gen(function* () {
        const { process, pi, opener, told } = yield* opening("Go on.");
        pi.state.isStreaming = true;
        const echo = (text: string, timestamp: number) =>
          pi.write({ type: "message_start", message: { role: "user", content: text, timestamp } });
        yield* echo("Rewritten by an extension.", 0);
        yield* process.steer(delivering("Go on."));
        yield* pi.take("steering");
        expect(evidence(yield* told)).not.toContain(opener.deliveryId);
      }).pipe(Effect.scoped),
  );

  it.effect("drops nothing for a cleared text that a later, rewritten steer can explain", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      const first = yield* process.steer(delivering("X"));
      yield* tick;
      yield* process.steer(delivering("Y"));
      // pi took X, its echo not yet read, and an extension had made Y into X.
      const [taken] = pi.queue.steering.splice(0);
      pi.queue.steering.push({ ...taken!, timestamp: 30 });
      yield* process.interrupt;
      yield* pi.write({ type: "message_start", message: { ...taken } });
      const events = yield* told;
      expect(dropped(events)).toEqual([]);
      expect(steersRead(events)).toEqual([first.ref]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops what an interrupt cleared from each queue, skills included", () =>
    Effect.gen(function* () {
      const { process, told } = yield* running;
      const followUp = yield* process.prompt(skill("the diff"));
      yield* tick;
      const steer = yield* process.steer(skill("the docs"));
      yield* process.interrupt;
      const events = yield* told;
      expect(dropped(events)).toEqual([steer.ref, followUp.ref]);
      expect(steersRead(events)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops the follow-up, not an identical steer pi already read", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      const steer = yield* process.steer(delivering("Again."));
      yield* tick;
      const followUp = yield* process.prompt(delivering("Again."));
      yield* pi.take("steering");
      yield* process.interrupt;
      const events = yield* told;
      expect(dropped(events)).toEqual([followUp.ref]);
      expect(steersRead(events)).toEqual([steer.ref]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops the later of two identical steers when pi's queue held one", () =>
    Effect.gen(function* () {
      const { process, pi, told } = yield* running;
      const first = yield* process.steer(delivering("Again."));
      yield* tick;
      const second = yield* process.steer(delivering("Again."));
      // pi took the first, and the interrupt is asked before its echo is read.
      const taken = pi.queue.steering.shift()!;
      yield* process.interrupt;
      yield* pi.write({ type: "message_start", message: { ...taken } });
      const events = yield* told;
      expect(dropped(events)).toEqual([second.ref]);
      expect(steersRead(events)).toEqual([first.ref]);
    }).pipe(Effect.scoped),
  );
});
