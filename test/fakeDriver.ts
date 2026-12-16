/**
 * A fake headless driver for socket-seam tests. It records every start, prompt, and stop, and
 * the test plays the harness: it starts and ends turns, reports activity, and exits. It replaces
 * only the process: what regent knows about a harness without running it is on the registry
 * entry (`test/world.ts` builds the test machine's).
 */
// @effect-diagnostics nodeBuiltinImport:off -- `realProcesses` spawns a real child per start.
import * as NodeChildProcess from "node:child_process";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { processStart } from "../src/headless/processIdentity.ts";
import type { TurnFailure } from "../src/headless/turnFailure.ts";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  ASK_REDIRECT,
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  InputRefused,
  type LiveSetting,
  type LiveSettings,
  notLive,
  type ProcessExit,
  type PromptInput,
  SessionLost,
  type StartSpec,
  type TurnOutcome,
} from "../src/headless/Driver.ts";

export interface FakeProcess {
  readonly pid: number;
  /** The clock's time when the Supervisor started it. */
  readonly startedAt: number;
  readonly spec: StartSpec;
  readonly sessionRef: string;
  readonly prompts: Array<string>;
  /** Prompts and steers in order, as the driver was handed them. */
  readonly inputs: Array<PromptInput>;
  /** Steers in order, with the ref each got. */
  readonly steers: Array<{ readonly text: string; readonly ref: string }>;
  /**
   * Waits until the process has been handed `count` steers. Under `echoSteersEarly` the last
   * one's effect is then running and held, so a drain passes `held` to wait for the rest.
   */
  readonly steered: (count: number) => Effect.Effect<void>;
  /** How many interrupts the process got. */
  interrupts: number;
  /**
   * Waits until the process has had `count` interrupts. Under `holdInterrupts` the last one's
   * effect is then running and held, so a drain passes `held` to wait for the rest.
   */
  readonly interrupted: (count: number) => Effect.Effect<void>;
  /** Acknowledges the interrupt waiting under `holdInterrupts`. */
  readonly ackInterrupt: Effect.Effect<void>;
  /** Lets the steer waiting under `echoSteersEarly` return. */
  readonly releaseSteer: Effect.Effect<void>;
  /** The harness read a steer into the running turn. */
  readonly readSteer: (ref: string) => Effect.Effect<void>;
  /** The harness dropped a prompt or steer unread. */
  readonly dropInput: (ref: string) => Effect.Effect<void>;
  stopRequested: boolean;
  /** Waits until regent asks the process to stop, and gives the clock's time when it asked. */
  readonly stopRequest: Effect.Effect<number>;
  exited: boolean;
  /**
   * Waits until the Supervisor has handled every event this process emitted so far, reports
   * included: what they record is committed. Waiting on a read model after an event can pass
   * on the state from before it.
   */
  readonly handled: Effect.Effect<void>;
  /**
   * Waits until the Supervisor has let go of the process: its exit is recorded, or its lease was
   * refused. The Supervisor closes the process's scope only after it reports the exit.
   */
  readonly released: Effect.Effect<void>;
  readonly startTurn: Effect.Effect<void>;
  /** A turn the user typed, in a TUI that shares the process (Codex, ADR-0012). */
  readonly startTurnByHuman: Effect.Effect<void>;
  /** `failure`: why a failed turn failed, as a driver classes its harness's error (#418). */
  readonly endTurn: (
    outcome?: TurnOutcome,
    finalText?: string,
    failure?: TurnFailure,
  ) => Effect.Effect<void>;
  /** The user's Esc in a TUI that shares the process (Codex, #60). */
  readonly endTurnByHuman: Effect.Effect<void>;
  /** What `setTuiAttached` was told, in order, under `sharesProcess`. */
  readonly tui: Array<boolean>;
  /** A turn end that names the prompts it consumed, as Claude's SDK `result` does. */
  readonly result: (options: {
    readonly outcome: TurnOutcome;
    readonly finalText?: string;
    readonly finalItemId?: string;
    readonly promptRefs?: ReadonlyArray<string>;
    readonly failure?: TurnFailure;
  }) => Effect.Effect<void>;
  /** The `ref` each prompt got, in order. */
  readonly promptRefs: Array<string>;
  /** What `pendingWork` reports. */
  pendingWork: boolean;
  /** As pi with a prompt an extension consumes: a prompt starts no turn (`handled`). */
  handlesPrompts: boolean;
  readonly delta: (textId: string, text: string) => Effect.Effect<void>;
  readonly activity: (
    activity: Extract<DriverEvent, { readonly type: "activity" }>["activity"],
  ) => Effect.Effect<void>;
  readonly changeSession: (sessionRef: string) => Effect.Effect<void>;
  /** Reports the model the harness runs, as each driver does once it learns it. */
  readonly reportModel: (model: string) => Effect.Effect<void>;
  /** The harness compacted its context, as the Codex driver reports it. */
  readonly compact: Effect.Effect<void>;
  /** What the harness showed about a delivery's prompt. */
  readonly showInput: (
    evidence: Omit<Extract<DriverEvent, { readonly type: "input-evidence" }>, "type">,
  ) => Effect.Effect<void>;
  /**
   * The harness asks a person a question of its own (Claude's AskUserQuestion, Codex's
   * `request_user_input`), and is told what the driver answers: a child is sent to `regent_ask`
   * (unless `noAskRedirect`), and anyone else's question is cancelled and reported.
   */
  readonly ask: (question: string) => Effect.Effect<string>;
  /** Reports a dialog the driver cancelled, as the pi driver does. */
  readonly dialog: (method: string, title: string, detail?: string) => Effect.Effect<void>;
  /** Holds a tool call for the user, as the Claude driver's `canUseTool` does. */
  readonly requestApproval: (
    request: Partial<ApprovalRequest> & { readonly requestId: string },
  ) => Effect.Effect<void>;
  /** The harness withdrew a held call, as an interrupt does. */
  readonly withdrawApproval: (requestId: string) => Effect.Effect<void>;
  /** The harness stops waiting for a held call without reporting it. */
  readonly forgetApproval: (requestId: string) => void;
  /** Answers the process received, in order. */
  readonly answers: Array<{ readonly requestId: string; readonly answer: ApprovalAnswer }>;
  /** Settings `regent set` applied live, in order. */
  readonly settings: Array<LiveSettings>;
  /** Role blocks the Supervisor put in the session live (`setRoleInstructions`, #848), in order. */
  readonly roleInstructions: Array<string | undefined>;
  /** The process exits by itself, as on a crash. */
  readonly exit: (code?: number) => Effect.Effect<void>;
  /**
   * The process found it cannot resume its session after all, and exits: Claude's "No
   * conversation found", or its `resume_return` dialog.
   */
  readonly failResume: (detail: string) => Effect.Effect<void>;
}

export interface FakeDriverOptions {
  /**
   * As Claude's process: a prompt starts the harness working (`turn-started`) by itself. Claude's
   * Turn ledger comes from its hooks, so the test plays those.
   */
  readonly startsTurnOnPrompt?: boolean;
  /** When set, `stop` waits for the test to call `exit`, so it can watch the gap. */
  readonly holdStops?: boolean;
  /** When set, `interrupt` waits for `ackInterrupt`, as a harness that is slow to answer. */
  readonly holdInterrupts?: boolean;
  /**
   * When set, the harness reads each steer before `steer` returns, which then waits for
   * `releaseSteer`: the echo wins the race with the steer's own reply.
   */
  readonly echoSteersEarly?: boolean;
  /**
   * With `startsTurnOnPrompt`: a prompt does not emit `turn-started`, so the test emits it with
   * `startTurn` later, as a driver event the Supervisor has not handled yet when the hook arrives.
   */
  readonly lateTurnStarts?: boolean;
  /** No live settings at all, so `regent set` restarts the process. */
  readonly noLiveSettings?: boolean;
  /** The session takes an edited role live (`setRoleInstructions`), as OpenCode's does (#848). */
  readonly liveRoleInstructions?: boolean;
  /**
   * The settings it applies live, as a real driver does (`notLive`): any other fails, so
   * `regent set` restarts the process. Absent: it records every setting.
   */
  readonly liveSettings?: ReadonlyArray<LiveSetting>;
  /** When set, `start` waits for `releaseStarts`, so a delivery's effect stays running. */
  readonly holdStarts?: boolean;
  /**
   * When set, each process has a real pid: a `sleep` that leads its own process group and
   * outlives the fake's exit, as a headless process whose watchdog failed outlives its daemon.
   * `killSurvivors` ends the ones still running.
   */
  readonly realProcesses?: boolean;
  /** As Codex's and OpenCode's processes: a TUI joins it at its `attachEndpoint` (#60). */
  readonly sharesProcess?: boolean;
  /**
   * As pi's process: a child's own question is cancelled and reported, as anyone else's is.
   * pi has no native question; its extension dialogs are never sent to `regent_ask`.
   */
  readonly noAskRedirect?: boolean;
  /**
   * As pi's and Codex's drivers: a prompt delivered while a turn runs is `queued`, and an
   * interrupt reports it `input-dropped`, as the driver clears the harness's queue.
   */
  readonly dropsQueuedPromptsOnInterrupt?: boolean;
  /**
   * As Claude's and Codex's drivers: the ref of a prompt or steer is the id the harness records
   * with it, derived from its delivery id.
   */
  readonly promptId?: (deliveryId: string) => string;
}

/**
 * Where the test holds or fails a prompt or steer: before its send is recorded, or after the send
 * is recorded and the process has the prompt, before the driver's call returns. `refused`: after
 * the send, the harness refuses it and holds nothing of it (pi `success:false`, a Codex error
 * reply); the process records no prompt. Only failures take it.
 */
export type WritePoint = "before-send" | "after-send" | "refused";

/** An event, and what resolves once the Supervisor has handled it. */
interface Emitted {
  readonly event: DriverEvent;
  readonly handled: Deferred.Deferred<void>;
}

export const makeFakeDriver = (options: FakeDriverOptions = {}) => {
  const processes: Array<FakeProcess> = [];
  let nextPid = 900_001;
  let sessions = 0;
  /** Fails this many starts before succeeding. */
  let failStarts = 0;
  /** Fails this many prompts and steers, at this point, before succeeding. */
  let failWrites: { count: number; at: WritePoint } = { count: 0, at: "before-send" };
  /** Holds this many prompts and steers, at this point, until `releaseWrites`. */
  let holdWrites: { count: number; at: WritePoint } = { count: 0, at: "before-send" };
  /** Writes that have waited under `holdNextWrites`. */
  let writesWaiting = 0;
  const writeHeld = Deferred.makeUnsafe<void>();
  let writeGate = Deferred.makeUnsafe<void>();
  /**
   * Runs a prompt's or steer's write as a driver does: the send (`handOver`) just before it,
   * nothing written when the send is refused, and the test's holds and failures around it.
   */
  const write = <A>(
    operation: string,
    input: PromptInput,
    record: Effect.Effect<A>,
  ): Effect.Effect<A, DriverError | InputRefused> =>
    Effect.gen(function* () {
      const failure = failWrites.count > 0 ? failWrites.at : undefined;
      if (failure !== undefined) failWrites.count--;
      const held = holdWrites.count > 0 ? holdWrites.at : undefined;
      if (held !== undefined) holdWrites.count--;
      const hold = Effect.gen(function* () {
        // Taken before the test hears of the hold: its release swaps in the next gate.
        const gate = writeGate;
        writesWaiting++;
        yield* Deferred.succeed(writeHeld, undefined);
        yield* Deferred.await(gate);
      });
      if (held === "before-send") yield* hold;
      if (failure === "before-send") {
        return yield* new DriverError({ operation, detail: "fake failure before the send" });
      }
      yield* input.handOver(input.text);
      if (failure === "refused") {
        return yield* new InputRefused({ operation, detail: "fake refusal" });
      }
      const recorded = yield* record;
      if (held === "after-send") yield* hold;
      if (failure === "after-send") {
        return yield* new DriverError({ operation, detail: "fake failure after the send" });
      }
      return recorded;
    });
  /** Starts waiting under `holdStarts`. */
  let startsWaiting = 0;
  /** Sessions whose transcript is gone, with when their file last changed, if it is there. */
  const lostSessions = new Map<string, number | undefined>();
  const lostStarts: Array<string> = [];
  const startGate = Deferred.makeUnsafe<void>();
  /** Tests waiting in `started` for a Thread's first process. */
  const startWaiters: Array<{
    readonly threadId: string;
    readonly done: Deferred.Deferred<FakeProcess>;
  }> = [];
  const startHeld = Deferred.makeUnsafe<void>();
  const survivors: Array<number> = [];
  const realPid = () => {
    const child = NodeChildProcess.spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    child.unref();
    survivors.push(child.pid!);
    return child.pid!;
  };

  const driver: HeadlessDriver = {
    start: (spec) =>
      Effect.gen(function* () {
        if (options.holdStarts === true) {
          startsWaiting++;
          yield* Deferred.succeed(startHeld, undefined);
          yield* Deferred.await(startGate);
        }
        if (failStarts > 0) {
          failStarts--;
          return yield* new DriverError({ operation: "start", detail: "fake start failure" });
        }
        if (spec.sessionRef !== undefined && spec.mustResume && lostSessions.has(spec.sessionRef)) {
          const modifiedAt = lostSessions.get(spec.sessionRef);
          lostStarts.push(spec.sessionRef);
          return yield* new SessionLost({
            sessionRef: spec.sessionRef,
            detail: "its transcript is missing",
            ...(modifiedAt === undefined ? {} : { modifiedAt }),
          });
        }
        const events = yield* Queue.unbounded<Emitted, Cause.Done>();
        let lastHandled: Deferred.Deferred<void> | undefined;
        let inTurn = false;
        /** Under `dropsQueuedPromptsOnInterrupt`: prompts queued behind the running turn. */
        const queued: Array<string> = [];
        const emit = (event: DriverEvent) =>
          Effect.gen(function* () {
            if (event.type === "turn-started") {
              inTurn = true;
              // The new turn took what was queued.
              queued.length = 0;
            }
            if (event.type === "turn-ended") inTurn = false;
            const handled = yield* Deferred.make<void>();
            lastHandled = handled;
            yield* Queue.offer(events, { event, handled });
          });
        const exitDeferred = yield* Deferred.make<ProcessExit>();
        const stopAsked = yield* Deferred.make<number>();
        const releasedDeferred = yield* Deferred.make<void>();
        let interruptAck = yield* Deferred.make<void>();
        let steerRelease = yield* Deferred.make<void>();
        const sessionRef = spec.sessionRef ?? `/fake/sessions/${++sessions}.jsonl`;
        /** Calls held for the user. */
        const held = new Set<string>();
        /** Waits until `current()` reaches a count, for `steered` and `interrupted`. */
        const counter = (current: () => number) => {
          const waiters: Array<{
            readonly count: number;
            readonly reached: Deferred.Deferred<void>;
          }> = [];
          return {
            reached: (count: number) =>
              Effect.suspend(() => {
                if (current() >= count) return Effect.void;
                const reached = Deferred.makeUnsafe<void>();
                waiters.push({ count, reached });
                return Deferred.await(reached);
              }),
            /** Resolves the waiters whose count has been reached. */
            check: () => {
              for (const waiter of waiters) {
                if (current() >= waiter.count) Deferred.doneUnsafe(waiter.reached, Exit.void);
              }
            },
          };
        };
        const steerCount = counter(() => fake.steers.length);
        const interruptCount = counter(() => fake.interrupts);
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
          startedAt: yield* Clock.currentTimeMillis,
          spec,
          sessionRef,
          prompts: [],
          inputs: [],
          steers: [],
          steered: steerCount.reached,
          interrupts: 0,
          interrupted: interruptCount.reached,
          ackInterrupt: Effect.suspend(() => Deferred.succeed(interruptAck, undefined)),
          releaseSteer: Effect.suspend(() => Deferred.succeed(steerRelease, undefined)),
          readSteer: (ref) => emit({ type: "steer-read", ref }),
          dropInput: (ref) => emit({ type: "input-dropped", ref }),
          promptRefs: [],
          pendingWork: false,
          handlesPrompts: false,
          stopRequested: false,
          stopRequest: Deferred.await(stopAsked),
          exited: false,
          handled: Effect.suspend(() =>
            lastHandled === undefined ? Effect.void : Deferred.await(lastHandled),
          ),
          released: Deferred.await(releasedDeferred),
          startTurn: emit({ type: "turn-started" }),
          startTurnByHuman: emit({ type: "turn-started", byHuman: true }),
          endTurn: (outcome = "completed", finalText, failure) =>
            emit({
              type: "turn-ended",
              outcome,
              finalText,
              ...(failure === undefined ? {} : { failure }),
            }),
          endTurnByHuman: emit({
            type: "turn-ended",
            outcome: "interrupted",
            finalText: undefined,
            byHuman: true,
          }),
          tui: [],
          result: ({ outcome, finalText, finalItemId, promptRefs, failure }) =>
            emit({
              type: "turn-ended",
              outcome,
              finalText,
              ...(finalItemId === undefined ? {} : { finalItemId }),
              promptRefs: promptRefs ?? [],
              ...(failure === undefined ? {} : { failure }),
            }),
          delta: (textId, text) => emit({ type: "text-delta", textId, text }),
          activity: (activity) => emit({ type: "activity", activity }),
          changeSession: (ref) => emit({ type: "session-changed", sessionRef: ref }),
          reportModel: (model) => emit({ type: "model-reported", model }),
          compact: emit({ type: "context-compacted" }),
          showInput: (evidence) => emit({ type: "input-evidence", ...evidence }),
          ask: (question) =>
            spec.hasParent === true && options.noAskRedirect !== true
              ? Effect.succeed(ASK_REDIRECT)
              : emit({ type: "dialog-cancelled", method: "AskUserQuestion", title: question }).pipe(
                  Effect.as("No one is here to answer; the question went to the human."),
                ),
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
          roleInstructions: [],
          exit: (code = 1) => exit(code),
          failResume: (detail) => exit(1, new SessionLost({ sessionRef, detail })),
        };
        processes.push(fake);
        for (const waiter of startWaiters.filter((w) => w.threadId === spec.threadId)) {
          startWaiters.splice(startWaiters.indexOf(waiter), 1);
          Deferred.doneUnsafe(waiter.done, Effect.succeed(fake));
        }
        yield* Effect.addFinalizer(() =>
          exit(0).pipe(Effect.andThen(Deferred.succeed(releasedDeferred, undefined))),
        );
        return {
          pid: fake.pid,
          processStart:
            options.realProcesses === true
              ? (processStart(fake.pid) ?? "")
              : `fake-start-${fake.pid}`,
          sessionRef,
          prompt: (input: PromptInput) =>
            fake.exited
              ? Effect.fail(new DriverError({ operation: "deliver a prompt", detail: "exited" }))
              : write(
                  "deliver a prompt",
                  input,
                  Effect.gen(function* () {
                    const { deliveryId, text } = input;
                    fake.inputs.push(input);
                    fake.prompts.push(text);
                    const ref =
                      options.promptId?.(deliveryId) ?? `ref-${fake.pid}-${fake.prompts.length}`;
                    fake.promptRefs.push(ref);
                    if (fake.handlesPrompts) return { disposition: "handled" as const, ref };
                    if (options.dropsQueuedPromptsOnInterrupt === true && inTurn) {
                      queued.push(ref);
                      return { disposition: "queued" as const, ref };
                    }
                    // As the Claude driver does: a prompt starts the harness working.
                    if (options.startsTurnOnPrompt === true && options.lateTurnStarts !== true) {
                      yield* fake.startTurn;
                    }
                    return { disposition: "started" as const, ref };
                  }),
                ),
          steer: (input: PromptInput) =>
            fake.exited
              ? Effect.fail(new DriverError({ operation: "steer", detail: "exited" }))
              : write(
                  "steer",
                  input,
                  Effect.gen(function* () {
                    const { deliveryId, text } = input;
                    const ref =
                      options.promptId?.(deliveryId) ??
                      `steer-${fake.pid}-${fake.steers.length + 1}`;
                    fake.inputs.push(input);
                    fake.steers.push({ text, ref });
                    if (options.echoSteersEarly === true) {
                      yield* fake.readSteer(ref);
                      // After the echo, so `handled` after `steered` waits for it.
                      steerCount.check();
                      yield* Deferred.await(steerRelease);
                      steerRelease = yield* Deferred.make<void>();
                    } else steerCount.check();
                    return { disposition: "queued" as const, ref };
                  }),
                ),
          interrupt: Effect.gen(function* () {
            fake.interrupts++;
            for (const ref of queued.splice(0)) yield* emit({ type: "input-dropped", ref });
            // After what the interrupt emits, so `handled` after `interrupted` waits for it.
            interruptCount.check();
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
          ...(options.liveRoleInstructions === true
            ? {
                setRoleInstructions: (block: string | undefined) =>
                  Effect.sync(() => {
                    fake.roleInstructions.push(block);
                  }),
              }
            : {}),
          ...(options.noLiveSettings === true
            ? {}
            : {
                applySettings: (settings: LiveSettings) =>
                  Effect.suspend(() => {
                    const problem =
                      options.liveSettings === undefined
                        ? undefined
                        : notLive(settings, options.liveSettings);
                    if (problem !== undefined) return Effect.fail(problem);
                    fake.settings.push(settings);
                    return Effect.void;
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
            yield* Deferred.succeed(stopAsked, yield* Clock.currentTimeMillis);
            if (options.holdStops !== true) yield* exit(0);
            return yield* Deferred.await(exitDeferred);
          }),
        };
      }),
  };

  return {
    driver,
    processes,
    /** The newest process. */
    get latest(): FakeProcess {
      const last = processes.at(-1);
      if (last === undefined) throw new Error("No fake process has started");
      return last;
    },
    get prompts(): Array<string> {
      return processes.flatMap((process) => process.prompts);
    },
    /**
     * The Thread's newest process, once one has started. It waits on the start alone, not on
     * `drain`, so it works while the test holds other effects running, such as a hook.
     */
    started: (threadId: string): Effect.Effect<FakeProcess> =>
      Effect.suspend(() => {
        const existing = processes.findLast((p) => p.spec.threadId === threadId);
        if (existing !== undefined) return Effect.succeed(existing);
        const done = Deferred.makeUnsafe<FakeProcess>();
        startWaiters.push({ threadId, done });
        return Deferred.await(done);
      }),
    failNextStarts: (count: number) => {
      failStarts = count;
    },
    /** Fails the next `count` prompts and steers, before their send, after it, or as refused. */
    failNextWrites: (count: number, at: WritePoint) => {
      failWrites = { count, at };
    },
    /**
     * Holds the next `count` prompts and steers, before their send or after it, until
     * `releaseWrites`. The delivery's effect stays running meanwhile, so `drain` would wait on it.
     */
    holdNextWrites: (count: number, at: WritePoint) => {
      holdWrites = { count, at };
    },
    /** Waits until the first write waits under `holdNextWrites`. */
    writeHeld: Deferred.await(writeHeld),
    /** How many writes have waited under `holdNextWrites`. */
    get writesWaiting(): number {
      return writesWaiting;
    },
    /** Lets every write waiting under `holdNextWrites` go on. */
    releaseWrites: Effect.suspend(() => {
      const gate = writeGate;
      writeGate = Deferred.makeUnsafe<void>();
      return Deferred.succeed(gate, undefined);
    }).pipe(Effect.asVoid),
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
    /**
     * Waits until the first start waits under `holdStarts`: the effect that started it is
     * running, so `drain` would wait on it.
     */
    startHeld: Deferred.await(startHeld),
    /** Lets every start waiting under `holdStarts` go on. */
    releaseStarts: Deferred.succeed(startGate, undefined).pipe(Effect.asVoid),
    /** The session's transcript is gone; `modifiedAt` says its file is still there. */
    loseSession: (sessionRef: string, modifiedAt?: number) => {
      lostSessions.set(sessionRef, modifiedAt);
    },
    /** Starts refused as lost, by the session each tried to resume, oldest first. */
    lostStarts: lostStarts as ReadonlyArray<string>,
  };
};

export type FakeDriver = ReturnType<typeof makeFakeDriver>;
