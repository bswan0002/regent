/**
 * The real Codex Driver and app-server transport, against a scripted fake `codex app-server`
 * (`fixtures/fake-codex.ts`) on a real unix socket, so no model runs. These run on the live
 * clock: they spawn real processes.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns real fake-codex processes and reads their log files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { CODEX_MCP_SERVER, makeCodexDriver } from "../src/codex/CodexDriver.ts";
import { makeCodexHarness } from "../src/codex/harness.ts";
import { codexPolicy, parseCodexModel } from "../src/codex/policy.ts";
import { ASK_REDIRECT, type DriverEvent } from "../src/headless/Driver.ts";
import type { PermissionMode } from "../src/threads/vocabulary.ts";
import { tempStateDir } from "./harness.ts";

const FAKE_CODEX = NodePath.join(import.meta.dirname, "fixtures", "fake-codex.ts");

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const start = (
  options: {
    readonly sessionRef?: string;
    readonly mustResume?: boolean;
    readonly permissionMode?: PermissionMode;
    readonly launchArgs?: ReadonlyArray<string>;
    readonly hasParent?: boolean;
    /** Undefined: Codex's own default (#245). */
    readonly model?: string | undefined;
  } = {},
) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const logFile = NodePath.join(dir, "codex.log");
    const driver = makeCodexDriver({
      command: FAKE_CODEX,
      adapter: { command: "/usr/bin/true", args: ["adapter"] },
    });
    const spawned = yield* driver.start({
      threadId: "thread-1",
      label: "alpha/one",
      cwd: dir,
      model: "model" in options ? options.model : "gpt-6-luna@low",
      permissionMode: options.permissionMode ?? "auto",
      sessionRef: options.sessionRef,
      mustResume: options.mustResume ?? false,
      launchArgs: options.launchArgs ?? [],
      ...(options.hasParent === undefined ? {} : { hasParent: options.hasParent }),
      env: {
        ...(process.env as Record<string, string>),
        FAKE_CODEX_LOG: logFile,
        REGENT_THREAD: "thread-1",
        REGENT_TOKEN: "token-1",
        REGENT_SOCKET: "/regent/daemon.sock",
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
    const requests = (method: string) =>
      logged()
        .filter((entry) => entry.method === method)
        .map((entry) => entry.params);
    return { spawned, events, models, pump, logged, requests, dir };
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

/** Waits until the fake app-server has sent a request with `method`. */
const untilAsked = (logged: () => ReadonlyArray<Record<string, any>>, method: string) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + 10_000;
    // oxlint-disable-next-line regent/no-polling-loop-in-tests -- the fake app-server is a real subprocess that only writes a log file.
    while (!logged().some((entry) => entry.asked === method)) {
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* Effect.die(new Error(`the fake app-server never asked ${method}`));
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

const turnEvents = (events: Array<DriverEvent>) =>
  events.filter((event) => event.type !== "activity");

describe("the Codex Driver", () => {
  it.live(
    "starts an app-server on a unix socket, starts a thread, and reads a turn from its events",
    () =>
      Effect.gen(function* () {
        const { spawned, events, logged, requests, dir } = yield* start();

        expect(spawned.sessionRef).toMatch(/^thread-\d+$/);
        const argv = logged()[0]!.argv as Array<string>;
        expect(argv.slice(0, 2)).toEqual(["app-server", "--listen"]);
        expect(argv[2]).toMatch(/^unix:\/\/.*\/s\.sock$/);
        expect(argv.slice(3)).toEqual(["-c", "check_for_update_on_startup=false"]);
        expect(logged()[0]!.cwd).toBe(NodeFS.realpathSync(dir));

        expect(requests("initialize")[0]).toMatchObject({
          clientInfo: { name: "regent" },
          capabilities: { experimentalApi: true },
        });
        // The model and effort, the policy for `auto`, regent's instructions, its Adapter with
        // the launch's credentials, and the token for the agent's shells, which Codex's default
        // shell policy drops (#234).
        expect(requests("thread/start")[0]).toMatchObject({
          model: "gpt-6-luna",
          cwd: dir,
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
              env: {
                REGENT_THREAD: "thread-1",
                REGENT_TOKEN: "token-1",
                REGENT_SOCKET: "/regent/daemon.sock",
                REGENT_HEADLESS: "1",
              },
            },
          },
        });

        const prompted = yield* spawned.prompt("hello");
        expect(prompted.disposition).toBe("started");
        expect(prompted.ref).toMatch(/^regent:/);
        yield* untilTurnEnds(events);

        expect(events).toEqual([
          { type: "turn-started" },
          { type: "activity", activity: { kind: "text", text: "echo: hello" } },
          {
            type: "turn-ended",
            outcome: "completed",
            finalText: "echo: hello",
            promptRefs: [prompted.ref],
          },
        ]);
        // Tagged as regent's, with the model and effort on the turn.
        expect(requests("turn/start")[0]).toMatchObject({
          threadId: spawned.sessionRef,
          input: [{ type: "text", text: "hello" }],
          clientUserMessageId: prompted.ref,
          turnTrigger: "regent",
          model: "gpt-6-luna",
          effort: "low",
        });
      }).pipe(Effect.scoped),
  );

  it.live("passes a Role's launch args to the app-server, ahead of regent's own", () =>
    Effect.gen(function* () {
      const { logged } = yield* start({
        launchArgs: ["-c", "model_verbosity=low", "--enable", "unified_exec"],
      });
      expect((logged()[0]!.argv as Array<string>).slice(3)).toEqual([
        "-c",
        "model_verbosity=low",
        "--enable",
        "unified_exec",
        "-c",
        "check_for_update_on_startup=false",
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("resumes the given thread with the model and policy passed again", () =>
    Effect.gen(function* () {
      const { spawned, requests } = yield* start({
        sessionRef: "thread-old",
        mustResume: true,
        permissionMode: "manual",
      });
      expect(spawned.sessionRef).toBe("thread-old");
      expect(requests("thread/start")).toEqual([]);
      expect(requests("thread/resume")[0]).toMatchObject({
        threadId: "thread-old",
        model: "gpt-6-luna",
        approvalPolicy: "untrusted",
        sandbox: "workspace-write",
        config: { model_reasoning_effort: "low" },
      });
    }).pipe(Effect.scoped),
  );

  it.live("reports the model Codex runs: the one passed, else its own default (#245)", () =>
    Effect.gen(function* () {
      const named = yield* start();
      yield* untilModelReported(named.models);
      expect(named.models).toEqual(["gpt-6-luna"]);

      const unnamed = yield* start({ model: undefined });
      expect(unnamed.requests("thread/start")[0]).not.toHaveProperty("model");
      yield* untilModelReported(unnamed.models);
      expect(unnamed.models).toEqual(["fake-codex-default"]);
      yield* unnamed.spawned.prompt("hello");
      yield* untilTurnEnds(unnamed.events);
      expect(unnamed.requests("turn/start")[0]).not.toHaveProperty("model");
    }).pipe(Effect.scoped),
  );

  it.live("reports a thread with turns that Codex no longer has as a lost session", () =>
    Effect.gen(function* () {
      const lost = yield* Effect.flip(start({ sessionRef: "missing", mustResume: true }));
      expect(lost).toMatchObject({ _tag: "SessionLost", sessionRef: "missing" });
    }).pipe(Effect.scoped),
  );

  it.live("starts a new thread when one without turns is gone", () =>
    Effect.gen(function* () {
      const { spawned, requests } = yield* start({ sessionRef: "missing" });
      expect(spawned.sessionRef).not.toBe("missing");
      expect(requests("thread/start")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.live("names Codex's writer lock when another session holds the thread", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(start({ sessionRef: "locked", mustResume: true }));
      expect(failed).toMatchObject({ _tag: "DriverError" });
      expect(failed.message).toContain("another Codex session holds thread locked");
    }).pipe(Effect.scoped),
  );

  it.live("queues a prompt in Codex's own queue while a turn runs, and Codex starts it", () =>
    Effect.gen(function* () {
      const { spawned, events, requests } = yield* start();
      const first = yield* spawned.prompt("wait-for-steer");
      yield* untilEvents(events, (event) => event.type === "turn-started");
      const queued = yield* spawned.prompt("next one");
      expect(queued.disposition).toBe("queued");
      expect(requests("thread/queue/add")[0]).toMatchObject({
        input: [{ text: "next one" }],
        clientUserMessageId: queued.ref,
      });
      const steered = yield* spawned.steer("go");
      yield* untilTurnEnds(events, 2);
      expect(turnEvents(events)).toEqual([
        { type: "turn-started" },
        { type: "steer-read", ref: steered.ref },
        {
          type: "turn-ended",
          outcome: "completed",
          finalText: "echo: go",
          promptRefs: [first.ref, steered.ref],
        },
        // Codex started the queued prompt by itself: still regent's turn, not Ben's.
        { type: "turn-started" },
        {
          type: "turn-ended",
          outcome: "completed",
          finalText: "echo: next one",
          promptRefs: [queued.ref],
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("steers with the running turn's id and its own client message id", () =>
    Effect.gen(function* () {
      const { spawned, events, requests } = yield* start();
      yield* spawned.prompt("wait-for-steer");
      yield* untilEvents(events, (event) => event.type === "turn-started");
      const steered = yield* spawned.steer("Change course.");
      expect(steered.disposition).toBe("queued");
      yield* untilTurnEnds(events);
      expect(requests("turn/steer")[0]).toMatchObject({
        expectedTurnId: "turn-1",
        clientUserMessageId: steered.ref,
        input: [{ text: "Change course." }],
      });
    }).pipe(Effect.scoped),
  );

  it.live("steers into no turn by starting one", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      const steered = yield* spawned.steer("hello");
      expect(steered.disposition).toBe("started");
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({ promptRefs: [steered.ref] });
    }).pipe(Effect.scoped),
  );

  it.live(
    "interrupts: drops regent's queued prompt, stops the turn, and cleans its background terminals",
    () =>
      Effect.gen(function* () {
        const { spawned, events, requests } = yield* start();
        yield* spawned.prompt("hang");
        yield* untilEvents(
          events,
          (event) => event.type === "activity" && event.activity.kind === "tool-started",
        );
        const queued = yield* spawned.prompt("never runs");
        expect(yield* spawned.pendingWork!).toBe(true);
        yield* spawned.interrupt;
        yield* untilTurnEnds(events);
        expect(turnEvents(events)).toEqual([
          { type: "turn-started" },
          { type: "input-dropped", ref: queued.ref },
          {
            type: "turn-ended",
            outcome: "interrupted",
            finalText: undefined,
            promptRefs: [expect.stringMatching(/^regent:/)],
          },
        ]);
        expect(requests("thread/queue/delete")).toHaveLength(1);
        expect(requests("turn/interrupt")[0]).toMatchObject({ turnId: "turn-1" });
        expect(requests("thread/backgroundTerminals/clean")).toHaveLength(1);
        // Nothing left running, and the queued prompt never started a turn.
        expect(yield* spawned.pendingWork!).toBe(false);
        expect(requests("turn/start")).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.live("fails the interrupt when a background terminal survives the clean", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      yield* spawned.prompt("stubborn");
      yield* untilEvents(events, (event) => event.type === "turn-started");
      const failed = yield* Effect.flip(spawned.interrupt);
      expect(failed.message).toContain("background terminal(s) still run");
    }).pipe(Effect.scoped),
  );

  it.live("an interrupt with no turn running only cleans background terminals", () =>
    Effect.gen(function* () {
      const { spawned, events, requests } = yield* start();
      yield* spawned.interrupt;
      yield* spawned.prompt("after");
      yield* untilTurnEnds(events);
      expect(requests("turn/interrupt")).toEqual([]);
      // The next turn is not taken for an interrupted one.
      expect(turnEvents(events).at(-1)).toMatchObject({ outcome: "completed" });
    }).pipe(Effect.scoped),
  );

  it.live("reports a turn Ben typed in a TUI as his, and one Codex started as its own", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      yield* spawned.prompt("then-ben");
      yield* untilTurnEnds(events, 2);
      yield* spawned.prompt("then-self");
      yield* untilTurnEnds(events, 4);
      expect(
        turnEvents(events)
          .filter((event) => event.type === "turn-started")
          .map((event) => (event.type === "turn-started" ? event.byBen === true : undefined)),
      ).toEqual([false, true, false, false]);
    }).pipe(Effect.scoped),
  );

  it.live("reports a failed turn with Codex's error", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      yield* spawned.prompt("fail");
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({
        outcome: "failed",
        detail: "model overloaded",
      });
    }).pipe(Effect.scoped),
  );

  it.live("holds a command Approval until Ben answers it", () =>
    Effect.gen(function* () {
      const { spawned, events, logged } = yield* start({ permissionMode: "manual" });
      yield* spawned.prompt("approve");
      yield* untilEvents(events, (event) => event.type === "approval-requested");
      const requested = events.find((event) => event.type === "approval-requested");
      expect(requested).toMatchObject({
        request: {
          tool: "command",
          input: { command: "rm -rf build" },
          title: "Codex wants to run: rm -rf build",
          reason: "it deletes files",
        },
      });
      const requestId = (requested as Extract<DriverEvent, { type: "approval-requested" }>).request
        .requestId;
      expect(
        yield* spawned.answerApproval!(requestId, { decision: "allow", scope: "session" }),
      ).toBe(true);
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({
        finalText: "approval: acceptForSession",
      });
      expect(logged().find((entry) => entry.answer !== undefined)?.result).toEqual({
        decision: "acceptForSession",
      });
      // Answered once: a second answer finds nothing pending.
      expect(yield* spawned.answerApproval!(requestId, { decision: "deny" })).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live("reports an Approval withdrawn when Codex settles it at an interrupt", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start({ permissionMode: "manual" });
      yield* spawned.prompt("approve");
      yield* untilEvents(events, (event) => event.type === "approval-requested");
      const requested = events.find((event) => event.type === "approval-requested") as Extract<
        DriverEvent,
        { type: "approval-requested" }
      >;
      yield* spawned.interrupt;
      yield* untilEvents(events, (event) => event.type === "approval-withdrawn");
      expect(events).toContainEqual({
        type: "approval-withdrawn",
        requestId: requested.request.requestId,
      });
    }).pipe(Effect.scoped),
  );

  it.live("cancels an MCP elicitation so Headless Codex never hangs, and reports it", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      yield* spawned.prompt("elicit");
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({ finalText: "elicitation: cancel" });
      expect(events).toContainEqual({
        type: "dialog-cancelled",
        method: "mcpServer/elicitation/request",
        title: "docs asked: Which page?",
      });
    }).pipe(Effect.scoped),
  );

  it.live("answers request_user_input empty and reports it, for a Thread with no Parent", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      yield* spawned.prompt("ask-input");
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({ finalText: "input: {}" });
      expect(events).toContainEqual({
        type: "dialog-cancelled",
        method: "item/tool/requestUserInput",
        title: "Codex asked for input",
        detail: "Which branch?",
      });
    }).pipe(Effect.scoped),
  );

  it.live("redirects a Child's request_user_input to regent_ask, with no Attention item", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start({ hasParent: true });
      yield* spawned.prompt("ask-input");
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({
        finalText: `input: {"branch":{"answers":["${ASK_REDIRECT}"]}}`,
      });
      expect(events.some((event) => event.type === "dialog-cancelled")).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live("stops the app-server, resolves once it has exited, and removes its socket", () =>
    Effect.gen(function* () {
      const { spawned, pump, logged } = yield* start();
      const socket = (logged()[0]!.argv as Array<string>)[2]!.replace("unix://", "");
      expect(NodeFS.existsSync(socket)).toBe(true);
      const exit = yield* spawned.stop;
      expect(isAlive(spawned.pid)).toBe(false);
      expect(exit.detail).toMatch(/exited/);
      // Gone with the process, before the scope closes: a Daemon may exit first.
      expect(NodeFS.existsSync(NodePath.dirname(socket))).toBe(false);
      yield* Fiber.join(pump);
    }).pipe(Effect.scoped),
  );

  it.live("reports an app-server that exits by itself", () =>
    Effect.gen(function* () {
      const { spawned } = yield* start();
      process.kill(spawned.pid, "SIGKILL");
      const exit = yield* spawned.exited;
      expect(exit.detail).toMatch(/exited/);
    }).pipe(Effect.scoped),
  );
});

describe("the Codex Driver with a TUI attached (#60)", () => {
  it("opens the TUI as a second client of the app-server, with the Thread's model", () => {
    const harness = makeCodexHarness({ command: "/bin/codex" });
    expect(harness.attach!.style).toBe("shared");
    expect(
      harness.attach!.command({
        cwd: "/work",
        model: "gpt-6-luna@low",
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

  it.live("names the thread, which persists a new one so a TUI can resume it", () =>
    Effect.gen(function* () {
      const { spawned, requests } = yield* start();
      expect(requests("thread/name/set")).toEqual([
        { threadId: spawned.sessionRef, name: "regent alpha/one" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("gives the TUI its endpoint: the app-server's socket", () =>
    Effect.gen(function* () {
      const { spawned, logged } = yield* start();
      expect(spawned.attachEndpoint).toBe((logged()[0]!.argv as Array<string>)[2]);
    }).pipe(Effect.scoped),
  );

  it.live("leaves an Approval to the TUI, which answers it, and reports nothing", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start({ permissionMode: "manual" });
      yield* spawned.setTuiAttached!(true);
      yield* spawned.prompt("approve-in-tui");
      yield* untilTurnEnds(events);
      expect(turnEvents(events).map((event) => event.type)).toEqual(["turn-started", "turn-ended"]);
    }).pipe(Effect.scoped),
  );

  it.live("reports an Approval the TUI left unanswered once the TUI leaves", () =>
    Effect.gen(function* () {
      const { spawned, events, logged } = yield* start({ permissionMode: "manual" });
      yield* spawned.setTuiAttached!(true);
      yield* spawned.prompt("approve");
      yield* untilAsked(logged, "item/commandExecution/requestApproval");
      // A round trip on the same socket: the request reached the Driver before its reply.
      yield* spawned.pendingWork!;

      yield* spawned.setTuiAttached!(false);
      yield* untilEvents(events, (event) => event.type === "approval-requested");
      const requested = events.find((event) => event.type === "approval-requested") as Extract<
        DriverEvent,
        { type: "approval-requested" }
      >;
      expect(
        yield* spawned.answerApproval!(requested.request.requestId, { decision: "deny" }),
      ).toBe(true);
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({ finalText: "approval: decline" });
    }).pipe(Effect.scoped),
  );

  it.live("leaves a dialog to the TUI, and cancels it once the TUI leaves", () =>
    Effect.gen(function* () {
      const { spawned, events, logged } = yield* start();
      yield* spawned.setTuiAttached!(true);
      yield* spawned.prompt("elicit");
      yield* untilAsked(logged, "mcpServer/elicitation/request");
      // A round trip on the same socket: the request reached the Driver before its reply.
      yield* spawned.pendingWork!;

      yield* spawned.setTuiAttached!(false);
      yield* untilTurnEnds(events);
      expect(turnEvents(events).at(-1)).toMatchObject({ finalText: "elicitation: cancel" });
      expect(events.some((event) => event.type === "dialog-cancelled")).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.live("reports a turn interrupted without regent asking, with a TUI on it, as Ben's stop", () =>
    Effect.gen(function* () {
      const { spawned, events } = yield* start();
      yield* spawned.setTuiAttached!(true);
      yield* spawned.prompt("ben-esc");
      yield* untilTurnEnds(events);
      yield* spawned.prompt("hang");
      yield* untilEvents(events, (event) => event.type === "turn-started", 2);
      yield* spawned.interrupt;
      yield* untilTurnEnds(events, 2);
      const ends = turnEvents(events).filter((event) => event.type === "turn-ended");
      expect(ends[0]).toMatchObject({ outcome: "interrupted", byBen: true });
      expect(ends[1]).toMatchObject({ outcome: "interrupted" });
      expect(ends[1]).not.toHaveProperty("byBen");
    }).pipe(Effect.scoped),
  );
});

describe("Codex Permission modes and models", () => {
  it("maps every Permission mode to an approval policy, sandbox, and reviewer", () => {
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

  it("reads an optional effort after @ in the model", () => {
    expect(parseCodexModel("gpt-6-luna@low")).toEqual({ model: "gpt-6-luna", effort: "low" });
    expect(parseCodexModel("gpt-6-luna")).toEqual({ model: "gpt-6-luna", effort: undefined });
    expect(parseCodexModel("gpt-6-luna@")).toEqual({ model: "gpt-6-luna@", effort: undefined });
  });
});
