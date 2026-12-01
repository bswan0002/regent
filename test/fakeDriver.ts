/**
 * A fake Headless Driver for socket-seam tests. It records every start, prompt, and stop, and
 * the test plays the Harness: it starts and ends turns, reports activity, and exits.
 */
// @effect-diagnostics nodeBuiltinImport:off -- `realProcesses` spawns a real child per start.
import * as NodeChildProcess from "node:child_process";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ADAPTER_PLUGIN_DIR, birthArgv } from "../src/claude/ClaudeDriver.ts";
import { transcriptFacts } from "../src/claude/transcript.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  type BirthSpec,
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  type LiveSettings,
  type ProcessExit,
  SessionLost,
  type StartSpec,
  type TurnOutcome,
} from "../src/headless/Driver.ts";

export interface FakeProcess {
  readonly pid: number;
  readonly spec: StartSpec;
  readonly sessionRef: string;
  readonly prompts: Array<string>;
  /** Steers in order, with the ref each got. */
  readonly steers: Array<{ readonly text: string; readonly ref: string }>;
  /** How many interrupts the process got. */
  interrupts: number;
  /** Acknowledges the interrupt waiting under `holdInterrupts`. */
  readonly ackInterrupt: Effect.Effect<void>;
  /** Lets the steer waiting under `echoSteersEarly` return. */
  readonly releaseSteer: Effect.Effect<void>;
  /** The Harness read a steer into the running turn. */
  readonly readSteer: (ref: string) => Effect.Effect<void>;
  /** The Harness dropped a prompt or steer unread. */
  readonly dropInput: (ref: string) => Effect.Effect<void>;
  stopRequested: boolean;
  exited: boolean;
  /**
   * Waits until the Supervisor has handled every event this process emitted so far, reports
   * included: what they record is committed. Waiting on a read model after an event can pass
   * on the state from before it.
   */
  readonly handled: Effect.Effect<void>;
  readonly startTurn: Effect.Effect<void>;
  /** A turn Ben typed, in a TUI that shares the process (Codex, ADR-0012). */
  readonly startTurnByBen: Effect.Effect<void>;
  readonly endTurn: (outcome?: TurnOutcome, finalText?: string) => Effect.Effect<void>;
  /** Ben's Esc in a TUI that shares the process (Codex, #60). */
  readonly endTurnByBen: Effect.Effect<void>;
  /** What `setTuiAttached` was told, in order, under `sharesProcess`. */
  readonly tui: Array<boolean>;
  /** A turn end that names the prompts it consumed, as Claude's SDK `result` does. */
  readonly result: (options: {
    readonly outcome: TurnOutcome;
    readonly finalText?: string;
    readonly promptRefs?: ReadonlyArray<string>;
  }) => Effect.Effect<void>;
  /** The `ref` each prompt got, in order. */
  readonly promptRefs: Array<string>;
  /** What `pendingWork` reports. */
  pendingWork: boolean;
  readonly activity: (
    activity: Extract<DriverEvent, { readonly type: "activity" }>["activity"],
  ) => Effect.Effect<void>;
  readonly changeSession: (sessionRef: string) => Effect.Effect<void>;
  /** The Harness compacted its context, as the Codex Driver reports it. */
  readonly compact: Effect.Effect<void>;
  /** Reports a dialog the Driver cancelled, as the pi Driver does. */
  readonly dialog: (method: string, title: string, detail?: string) => Effect.Effect<void>;
  /** Holds a tool call for Ben, as the Claude Driver's `canUseTool` does. */
  readonly requestApproval: (
    request: Partial<ApprovalRequest> & { readonly requestId: string },
  ) => Effect.Effect<void>;
  /** The Harness withdrew a held call, as an interrupt does. */
  readonly withdrawApproval: (requestId: string) => Effect.Effect<void>;
  /** The Harness stops waiting for a held call without reporting it. */
  readonly forgetApproval: (requestId: string) => void;
  /** Answers the process received, in order. */
  readonly answers: Array<{ readonly requestId: string; readonly answer: ApprovalAnswer }>;
  /** Settings `regent set` applied live, in order. */
  readonly settings: Array<LiveSettings>;
  /** The process exits by itself, as on a crash. */
  readonly exit: (code?: number) => Effect.Effect<void>;
  /**
   * The process found it cannot resume its session after all, and exits: Claude's "No
   * conversation found", or its `resume_return` dialog.
   */
  readonly failResume: (detail: string) => Effect.Effect<void>;
}

export interface FakeDriverOptions {
  /** As Claude's Driver: the Turn ledger comes from hooks. */
  readonly turnLedger?: "driver" | "hooks";
  /** When set, `stop` waits for the test to call `exit`, so it can watch the gap. */
  readonly holdStops?: boolean;
  /** When set, `interrupt` waits for `ackInterrupt`, as a Harness that is slow to answer. */
  readonly holdInterrupts?: boolean;
  /**
   * When set, the Harness reads each steer before `steer` returns, which then waits for
   * `releaseSteer`: the echo wins the race with the steer's own reply.
   */
  readonly echoSteersEarly?: boolean;
  /**
   * With `turnLedger: "hooks"`: a prompt does not emit `turn-started`, so the test emits it with
   * `startTurn` later, as a Driver event the Supervisor has not handled yet when the hook arrives.
   */
  readonly lateTurnStarts?: boolean;
  /** As pi's Driver: no live settings, so `regent set` restarts the process. */
  readonly noLiveSettings?: boolean;
  /** When set, `start` waits for `releaseStarts`, so a delivery's effect stays running. */
  readonly holdStarts?: boolean;
  /**
   * When set, each process has a real pid: a `sleep` that leads its own process group and
   * outlives the fake's exit, as a Headless process whose watchdog failed outlives its Daemon.
   * `killSurvivors` ends the ones still running.
   */
  readonly realProcesses?: boolean;
  /**
   * Where each session's Claude transcript is, for `endedByBen`, which then reads it as the
   * Claude Driver does. Absent, the Driver has no `endedByBen`.
   */
  readonly transcriptOf?: (sessionRef: string) => string;
  /** Transcript tips from the start, for a Daemon that resumes a session as it boots. */
  readonly transcriptTips?: Readonly<Record<string, number>>;
  /** As Codex's Driver: a TUI joins the running process at its `attachEndpoint` (#60). */
  readonly sharesProcess?: boolean;
}

/** An event, and what resolves once the Supervisor has handled it. */
interface Emitted {
  readonly event: DriverEvent;
  readonly handled: Deferred.Deferred<void>;
}

export const FAKE_CLAUDE = "/fake/bin/claude";

export const makeFakeDriver = (options: FakeDriverOptions = {}) => {
  const processes: Array<FakeProcess> = [];
  /** Every birth command asked for, in order. */
  const births: Array<BirthSpec> = [];
  let nextPid = 900_001;
  let sessions = 0;
  /** Fails this many starts before succeeding. */
  let failStarts = 0;
  /** Starts waiting under `holdStarts`. */
  let startsWaiting = 0;
  /** Sessions whose transcript is gone, with when their file last changed, if it is there. */
  const lostSessions = new Map<string, number | undefined>();
  /** When each session's transcript last had an entry, as `transcriptTip` reports it. */
  const tips = new Map<string, number>(Object.entries(options.transcriptTips ?? {}));
  const startGate = Deferred.makeUnsafe<void>();
  const survivors: Array<number> = [];
  const realPid = () => {
    const child = NodeChildProcess.spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    child.unref();
    survivors.push(child.pid!);
    return child.pid!;
  };

  const driver: HeadlessDriver = {
    ...(options.turnLedger === undefined ? {} : { turnLedger: options.turnLedger }),
    ...(options.sharesProcess === true ? { attachSharesProcess: true } : {}),
    // As the Claude Driver's, with a fake executable.
    birthCommand: (spec) =>
      Effect.sync(() => {
        births.push(spec);
        return {
          argv: birthArgv({ claude: FAKE_CLAUDE, pluginDir: ADAPTER_PLUGIN_DIR, spec }),
          transcriptPath: `/fake/transcripts/${spec.sessionId}.jsonl`,
        };
      }),
    transcriptTip: (spec) => Effect.sync(() => tips.get(spec.sessionRef)),
    ...(options.transcriptOf === undefined
      ? {}
      : {
          endedByBen: (spec: { readonly sessionRef: string }) =>
            Effect.sync(
              () => transcriptFacts(options.transcriptOf!(spec.sessionRef)).userInterrupted,
            ),
        }),
    start: (spec) =>
      Effect.gen(function* () {
        if (options.holdStarts === true) {
          startsWaiting++;
          yield* Deferred.await(startGate);
        }
        if (failStarts > 0) {
          failStarts--;
          return yield* new DriverError({ operation: "start", detail: "fake start failure" });
        }
        if (spec.sessionRef !== undefined && spec.mustResume && lostSessions.has(spec.sessionRef)) {
          const modifiedAt = lostSessions.get(spec.sessionRef);
          return yield* new SessionLost({
            sessionRef: spec.sessionRef,
            detail: "its transcript is missing",
            ...(modifiedAt === undefined ? {} : { modifiedAt }),
          });
        }
        const events = yield* Queue.unbounded<Emitted, Cause.Done>();
        let lastHandled: Deferred.Deferred<void> | undefined;
        const emit = (event: DriverEvent) =>
          Effect.gen(function* () {
            const handled = yield* Deferred.make<void>();
            lastHandled = handled;
            yield* Queue.offer(events, { event, handled });
          });
        const exitDeferred = yield* Deferred.make<ProcessExit>();
        let interruptAck = yield* Deferred.make<void>();
        let steerRelease = yield* Deferred.make<void>();
        const sessionRef = spec.sessionRef ?? `/fake/sessions/${++sessions}.jsonl`;
        /** Calls held for Ben. */
        const held = new Set<string>();
        const exit = (code: number, resumeFailed?: SessionLost) =>
          Effect.gen(function* () {
            if (fake.exited) return;
            fake.exited = true;
            yield* Queue.end(events);
            yield* Deferred.succeed(exitDeferred, {
              code,
              detail: `fake exited with code ${code}`,
              ...(resumeFailed === undefined ? {} : { resumeFailed }),
            });
          });
        const fake: FakeProcess = {
          pid: options.realProcesses === true ? realPid() : nextPid++,
          spec,
          sessionRef,
          prompts: [],
          steers: [],
          interrupts: 0,
          ackInterrupt: Effect.suspend(() => Deferred.succeed(interruptAck, undefined)),
          releaseSteer: Effect.suspend(() => Deferred.succeed(steerRelease, undefined)),
          readSteer: (ref) => emit({ type: "steer-read", ref }),
          dropInput: (ref) => emit({ type: "input-dropped", ref }),
          promptRefs: [],
          pendingWork: false,
          stopRequested: false,
          exited: false,
          handled: Effect.suspend(() =>
            lastHandled === undefined ? Effect.void : Deferred.await(lastHandled),
          ),
          startTurn: emit({ type: "turn-started" }),
          startTurnByBen: emit({ type: "turn-started", byBen: true }),
          endTurn: (outcome = "completed", finalText) =>
            emit({ type: "turn-ended", outcome, finalText }),
          endTurnByBen: emit({
            type: "turn-ended",
            outcome: "interrupted",
            finalText: undefined,
            byBen: true,
          }),
          tui: [],
          result: ({ outcome, finalText, promptRefs }) =>
            emit({
              type: "turn-ended",
              outcome,
              finalText,
              promptRefs: promptRefs ?? [],
            }),
          activity: (activity) => emit({ type: "activity", activity }),
          changeSession: (ref) => emit({ type: "session-changed", sessionRef: ref }),
          compact: emit({ type: "context-compacted" }),
          dialog: (method, title, detail) =>
            emit({
              type: "dialog-cancelled",
              method,
              title,
              ...(detail === undefined ? {} : { detail }),
            }),
          requestApproval: (request) =>
            Effect.suspend(() => {
              held.add(request.requestId);
              return emit({
                type: "approval-requested",
                request: { tool: "Write", input: {}, suggestions: [], ...request },
              });
            }).pipe(Effect.asVoid),
          withdrawApproval: (requestId) =>
            Effect.suspend(() => {
              held.delete(requestId);
              return emit({ type: "approval-withdrawn", requestId });
            }).pipe(Effect.asVoid),
          forgetApproval: (requestId) => {
            held.delete(requestId);
          },
          answers: [],
          settings: [],
          exit: (code = 1) => exit(code),
          failResume: (detail) => exit(1, new SessionLost({ sessionRef, detail })),
        };
        processes.push(fake);
        yield* Effect.addFinalizer(() => exit(0));
        return {
          pid: fake.pid,
          processStart:
            options.realProcesses === true
              ? (processStart(fake.pid) ?? "")
              : `fake-start-${fake.pid}`,
          sessionRef,
          prompt: (text: string) =>
            fake.exited
              ? Effect.fail(new DriverError({ operation: "deliver a prompt", detail: "exited" }))
              : Effect.gen(function* () {
                  fake.prompts.push(text);
                  const ref = `ref-${fake.pid}-${fake.prompts.length}`;
                  fake.promptRefs.push(ref);
                  // As the Claude Driver does: a prompt starts the Harness working.
                  if (options.turnLedger === "hooks" && options.lateTurnStarts !== true) {
                    yield* fake.startTurn;
                  }
                  return { disposition: "started" as const, ref };
                }),
          steer: (text: string) =>
            fake.exited
              ? Effect.fail(new DriverError({ operation: "steer", detail: "exited" }))
              : Effect.gen(function* () {
                  const ref = `steer-${fake.pid}-${fake.steers.length + 1}`;
                  fake.steers.push({ text, ref });
                  if (options.echoSteersEarly === true) {
                    yield* fake.readSteer(ref);
                    yield* Deferred.await(steerRelease);
                    steerRelease = yield* Deferred.make<void>();
                  }
                  return { disposition: "queued" as const, ref };
                }),
          interrupt: Effect.gen(function* () {
            fake.interrupts++;
            if (options.holdInterrupts !== true) return;
            yield* Deferred.await(interruptAck);
            interruptAck = yield* Deferred.make<void>();
          }),
          pendingWork: Effect.sync(() => fake.pendingWork),
          ...(options.sharesProcess === true
            ? {
                attachEndpoint: `unix:///fake/app-server-${fake.pid}.sock`,
                setTuiAttached: (attached: boolean) =>
                  Effect.sync(() => {
                    fake.tui.push(attached);
                  }),
              }
            : {}),
          answerApproval: (requestId: string, answer: ApprovalAnswer) =>
            Effect.sync(() => {
              if (!held.delete(requestId)) return false;
              fake.answers.push({ requestId, answer });
              return true;
            }),
          ...(options.noLiveSettings === true
            ? {}
            : {
                applySettings: (settings: LiveSettings) =>
                  Effect.sync(() => {
                    fake.settings.push(settings);
                  }),
              }),
          // The Supervisor handles events one at a time, so its pull past an event means it
          // finished handling that event.
          events: Stream.fromQueue(events).pipe(
            Stream.flatMap(({ event, handled }) =>
              Stream.make(event).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
          exited: Deferred.await(exitDeferred),
          stop: Effect.gen(function* () {
            fake.stopRequested = true;
            if (options.holdStops !== true) yield* exit(0);
            return yield* Deferred.await(exitDeferred);
          }),
        };
      }),
  };

  return {
    driver,
    processes,
    births,
    /** The newest process. */
    get latest(): FakeProcess {
      const last = processes.at(-1);
      if (last === undefined) throw new Error("No fake process has started");
      return last;
    },
    get prompts(): Array<string> {
      return processes.flatMap((process) => process.prompts);
    },
    failNextStarts: (count: number) => {
      failStarts = count;
    },
    /** The real processes `realProcesses` started. */
    survivors,
    /** Ends the real processes `realProcesses` started that still run. */
    killSurvivors: Effect.sync(() => {
      for (const pid of survivors) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }),
    /** How many starts wait under `holdStarts`. */
    get startsWaiting(): number {
      return startsWaiting;
    },
    /** Lets every start waiting under `holdStarts` go on. */
    releaseStarts: Deferred.succeed(startGate, undefined).pipe(Effect.asVoid),
    /** Something wrote to the session's transcript at `at`. */
    setTranscriptTip: (sessionRef: string, at: number) => {
      tips.set(sessionRef, at);
    },
    /** The session's transcript is gone; `modifiedAt` says its file is still there. */
    loseSession: (sessionRef: string, modifiedAt?: number) => {
      lostSessions.set(sessionRef, modifiedAt);
    },
  };
};

export type FakeDriver = ReturnType<typeof makeFakeDriver>;
