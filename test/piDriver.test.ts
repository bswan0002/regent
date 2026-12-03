/**
 * The real pi Driver and RPC transport, against a scripted fake `pi` (`fixtures/fake-pi.ts`)
 * so no model runs. These run on the live clock: they spawn real processes.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns and kills real fake-pi and holder processes, and reads their log files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type { DriverEvent, HeadlessProcess } from "../src/headless/Driver.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { PI_ADAPTER_EXTENSION } from "../src/pi/launch.ts";
import { makePiDriver } from "../src/pi/PiDriver.ts";
import { tempStateDir } from "./harness.ts";

const FAKE_PI = NodePath.join(import.meta.dirname, "fixtures", "fake-pi.ts");

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether any process is left in pi's process group, such as its pipe watchdog. */
const groupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

const start = (
  sessionRef?: string,
  launchArgs: ReadonlyArray<string> = [],
  /** `model: undefined`: pi's own default (#245). */
  options: { readonly model?: string | undefined } = {},
) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const logFile = NodePath.join(dir, "pi.log");
    const driver = makePiDriver({ command: FAKE_PI });
    const spawned = yield* driver.start({
      threadId: "thread-1",
      cwd: dir,
      model: "model" in options ? options.model : "openai-codex/gpt-6.2-sol",
      permissionMode: "auto",
      sessionRef,
      mustResume: false,
      launchArgs,
      env: {
        ...(process.env as Record<string, string>),
        FAKE_PI_LOG: logFile,
        REGENT_THREAD: "thread-1",
      },
    });
    const events: Array<DriverEvent> = [];
    /** The models the Driver reported (#245), kept apart from the turn's events. */
    const models: Array<string> = [];
    const pump = yield* spawned.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() =>
          event.type === "model-reported" ? models.push(event.model) : events.push(event),
        ),
      ),
      Effect.forkScoped,
    );
    const logged = () =>
      NodeFS.readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, any>);
    return { spawned, events, models, pump, logged, dir };
  });

/** Waits until `count` events pass `check`. */
const untilEvents = (
  events: Array<DriverEvent>,
  check: (event: DriverEvent) => boolean,
  count = 1,
) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + 10_000;
    // oxlint-disable-next-line regent/no-polling-loop-in-tests -- events arrive from a real subprocess into a plain array, which signals nothing to await.
    while (events.filter(check).length < count) {
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* Effect.die(new Error("the awaited events never arrived"));
      }
      // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the poll interval for a real subprocess (see above).
      yield* Effect.sleep("5 millis");
    }
  });

/** Waits until the Driver has reported a model. */
const untilModelReported = (models: Array<string>) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + 10_000;
    // oxlint-disable-next-line regent/no-polling-loop-in-tests -- reports arrive from a real subprocess into a plain array, which signals nothing to await.
    while (models.length === 0) {
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* Effect.die(new Error("the Driver reported no model"));
      }
      // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the poll interval for a real subprocess (see above).
      yield* Effect.sleep("5 millis");
    }
  });

const untilTurnEnds = (events: Array<DriverEvent>, count = 1) =>
  untilEvents(events, (event) => event.type === "turn-ended", count);

const untilToolStarts = (events: Array<DriverEvent>) =>
  untilEvents(
    events,
    (event) => event.type === "activity" && event.activity.kind === "tool-started",
  );

const turnEvents = (events: Array<DriverEvent>) =>
  events.filter((event) => event.type !== "activity");

describe("the pi Driver", () => {
  it.live(
    "starts pi in RPC mode, learns the session file, and reads a turn from the event stream",
    () =>
      Effect.gen(function* () {
        const { spawned, events, logged, dir } = yield* start();

        expect(spawned.sessionRef).toBe(`/fake-pi/sessions/${spawned.pid}.jsonl`);
        expect(logged()[0]).toMatchObject({
          // Every session loads regent's pi Adapter from the repo.
          argv: [
            "--mode",
            "rpc",
            "--model",
            "openai-codex/gpt-6.2-sol",
            "-e",
            PI_ADAPTER_EXTENSION,
          ],
          cwd: NodeFS.realpathSync(dir),
          thread: "thread-1",
        });

        expect(yield* spawned.prompt("hello")).toMatchObject({ disposition: "started" });
        yield* untilTurnEnds(events);

        expect(events).toEqual([
          { type: "turn-started" },
          {
            type: "activity",
            activity: { kind: "tool-started", tool: "bash", summary: '{"command":"echo hi"}' },
          },
          { type: "activity", activity: { kind: "tool-ended", tool: "bash", isError: false } },
          { type: "activity", activity: { kind: "text", text: "echo: hello" } },
          { type: "turn-ended", outcome: "completed", finalText: "echo: hello" },
        ]);
        expect(logged().find((entry) => entry.command?.type === "prompt")?.command).toMatchObject({
          message: "hello",
          streamingBehavior: "followUp",
        });
      }).pipe(Effect.scoped),
  );

  it.live("reports the model pi runs: the one passed, else pi's own default (#245)", () =>
    Effect.gen(function* () {
      const named = yield* start();
      yield* untilModelReported(named.models);
      expect(named.models).toEqual(["openai-codex/gpt-6.2-sol"]);

      const unnamed = yield* start(undefined, [], { model: undefined });
      expect(unnamed.logged()[0]!.argv).toEqual(["--mode", "rpc", "-e", PI_ADAPTER_EXTENSION]);
      yield* untilModelReported(unnamed.models);
      expect(unnamed.models).toEqual(["fake/default-model"]);
    }).pipe(Effect.scoped),
  );

  it.live("resumes the given session file", () =>
    Effect.gen(function* () {
      const { spawned, logged } = yield* start("/fake-pi/sessions/existing.jsonl");
      expect(spawned.sessionRef).toBe("/fake-pi/sessions/existing.jsonl");
      expect(logged()[0]!.argv).toEqual([
        "--mode",
        "rpc",
        "--session",
        "/fake-pi/sessions/existing.jsonl",
        "--model",
        "openai-codex/gpt-6.2-sol",
        "-e",
        PI_ADAPTER_EXTENSION,
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("passes a Role's [launch] args after regent's flags and before its Adapter", () =>
    Effect.gen(function* () {
      const { logged } = yield* start("/fake-pi/sessions/existing.jsonl", ["--thinking", "high"]);
      expect(logged()[0]!.argv).toEqual([
        "--mode",
        "rpc",
        "--session",
        "/fake-pi/sessions/existing.jsonl",
        "--model",
        "openai-codex/gpt-6.2-sol",
        "--thinking",
        "high",
        "-e",
        PI_ADAPTER_EXTENSION,
      ]);
      const attach = PI_HARNESS.attach!.command({
        cwd: "/w",
        model: "m",
        permissionMode: "auto",
        sessionRef: "/s.jsonl",
        launchArgs: ["--thinking", "high"],
      });
      expect(attach.args).toEqual([
        "--session",
        "/s.jsonl",
        "--model",
        "m",
        "--thinking",
        "high",
        "-e",
        PI_ADAPTER_EXTENSION,
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("keeps the turn open across a settle that leaves work pending", () =>
    Effect.gen(function* () {
      const { spawned, events, pump } = yield* start();
      yield* spawned.prompt("follow-up");
      yield* untilTurnEnds(events);
      // Every event pi will ever send, so an extra turn-ended cannot arrive after the check.
      yield* spawned.stop;
      yield* Fiber.join(pump);
      expect(turnEvents(events)).toEqual([
        { type: "turn-started" },
        { type: "turn-ended", outcome: "completed", finalText: "echo: follow-up" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("reads an aborted turn from the assistant stop reason when agent_settled omits it", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      yield* spawned.prompt("abort-me");
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({
        type: "turn-ended",
        outcome: "interrupted",
      });
    }).pipe(Effect.scoped),
  );

  it.live("steers into the running turn and reports when pi reads the steer", () =>
    Effect.gen(function* () {
      const { spawned, events, logged } = yield* start();
      yield* spawned.prompt("wait-for-steer");
      yield* untilToolStarts(events);
      const steered = yield* spawned.steer("Change course.");
      expect(steered.disposition).toBe("queued");
      yield* untilTurnEnds(events);
      expect(turnEvents(events)).toEqual([
        { type: "turn-started" },
        { type: "steer-read", ref: steered.ref },
        { type: "turn-ended", outcome: "completed", finalText: "echo: Change course." },
      ]);
      expect(
        logged().filter((entry) => entry.command?.type === "prompt")[1]?.command,
      ).toMatchObject({ message: "Change course.", streamingBehavior: "steer" });
    }).pipe(Effect.scoped),
  );

  it.live(
    "interrupts with clear_queue before abort, drops the unread steer, and ends the turn interrupted",
    () =>
      Effect.gen(function* () {
        const { spawned, events, logged } = yield* start();
        yield* spawned.prompt("hang");
        yield* untilToolStarts(events);
        const steered = yield* spawned.steer("Never read.");
        yield* spawned.interrupt;
        yield* untilTurnEnds(events);
        // agent_settled carried no `aborted`: the abort regent sent decides it.
        expect(turnEvents(events)).toEqual([
          { type: "turn-started" },
          { type: "input-dropped", ref: steered.ref },
          { type: "turn-ended", outcome: "interrupted", finalText: undefined },
        ]);
        // The abort's own tool_execution_end still reaches Peek; the Supervisor ignores it.
        expect(events).toContainEqual({
          type: "activity",
          activity: { kind: "tool-ended", tool: "bash", isError: true },
        });
        const commands = logged()
          .map((entry) => entry.command?.type)
          .filter((type) => type === "clear_queue" || type === "abort");
        expect(commands).toEqual(["clear_queue", "abort"]);

        // The process is kept, and its next turn is not taken for an aborted one.
        yield* spawned.prompt("after");
        yield* untilTurnEnds(events, 2);
        expect(turnEvents(events).at(-1)).toMatchObject({ outcome: "completed" });
      }).pipe(Effect.scoped),
  );

  it.live(
    "answers an extension dialog as cancelled so Headless pi never hangs, and reports it",
    () =>
      Effect.gen(function* () {
        const { spawned, events } = yield* start();
        yield* spawned.prompt("dialog");
        yield* untilTurnEnds(events);
        expect(turnEvents(events).at(-1)).toMatchObject({
          finalText: expect.stringContaining('"cancelled":true'),
        });
        expect(events).toContainEqual({
          type: "dialog-cancelled",
          method: "confirm",
          title: "Sure?",
        });
      }).pipe(Effect.scoped),
  );

  it.live("stops pi and resolves only once it has exited", () =>
    Effect.gen(function* () {
      const { spawned, pump } = yield* start();
      const exit = yield* spawned.stop;
      expect(isAlive(spawned.pid)).toBe(false);
      expect(exit.detail).toMatch(/exit/);
      // The event stream ends with the process.
      yield* Fiber.join(pump);
    }).pipe(Effect.scoped),
  );

  it.live("reports a process that exits by itself, and ends its watchdog", () =>
    Effect.gen(function* () {
      const { spawned }: { spawned: HeadlessProcess } = yield* start();
      process.kill(spawned.pid, "SIGKILL");
      const exit = yield* spawned.exited;
      expect(exit.detail).toBeTypeOf("string");
      // A signal ends pi as an exit code does. While the watchdog outlived it, every stop of pi
      // waited out its whole termination grace (#258).
      const deadline = (yield* Clock.currentTimeMillis) + 10_000;
      // oxlint-disable-next-line regent/no-polling-loop-in-tests -- the watchdog is a real process outside this test's reach; nothing signals its exit.
      while (groupAlive(spawned.pid) && (yield* Clock.currentTimeMillis) < deadline) {
        // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the poll interval for a real process (see above).
        yield* Effect.sleep("20 millis");
      }
      expect(groupAlive(spawned.pid)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live("stops pi when the Daemon that started it dies (pipe watchdog)", () =>
    Effect.gen(function* () {
      const holder = NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(import.meta.dirname, "fixtures", "hold-pi.ts")],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const piPid = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) =>
            holder.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
          ),
      );
      expect(isAlive(piPid)).toBe(true);

      holder.kill("SIGKILL");

      const deadline = (yield* Clock.currentTimeMillis) + 10_000;
      // oxlint-disable-next-line regent/no-polling-loop-in-tests -- waits for the watchdog to kill a real pi process; nothing signals its exit to this test.
      while (isAlive(piPid) && (yield* Clock.currentTimeMillis) < deadline) {
        // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the poll interval for a real process (see above).
        yield* Effect.sleep("20 millis");
      }
      expect(isAlive(piPid)).toBe(false);
    }),
  );
});

describe("the pi Driver and lost sessions (#14)", () => {
  const startOn = (sessionRef: string) =>
    makePiDriver({ command: FAKE_PI }).start({
      threadId: "thread-1",
      cwd: NodePath.dirname(sessionRef),
      model: "fake/model",
      permissionMode: "auto",
      sessionRef,
      mustResume: true,
      launchArgs: [],
      env: { ...(process.env as Record<string, string>), REGENT_THREAD: "thread-1" },
    });

  it.effect("refuses to start a session with turns whose file is missing or empty", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const file = NodePath.join(dir, "session.jsonl");
      expect(yield* Effect.flip(startOn(file))).toMatchObject({
        _tag: "SessionLost",
        sessionRef: file,
        detail: "its session file is missing",
      });
      NodeFS.writeFileSync(file, "");
      expect(yield* Effect.flip(startOn(file))).toMatchObject({
        _tag: "SessionLost",
        detail: "its session file is empty",
      });
    }).pipe(Effect.scoped),
  );
});
