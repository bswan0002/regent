/**
 * What the driver contract table (`driverContract.test.ts`) runs against: each driver's harness
 * facts, and the scripting adapter that plays its harness in-process. A new driver joins the
 * table with one entry: its facts and an adapter.
 */
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { claudePromptUuid } from "../src/claude/promptUuid.ts";
import { codexPromptId } from "../src/codex/CodexDriver.ts";
import { openCodePromptRef } from "../src/opencode/OpenCodeDriver.ts";
import { formatPrompt, formatSkill, formatSkills } from "../src/headless/envelope.ts";
import { encodeMentions, type SelectedSkill } from "../src/headless/mentions.ts";
import type {
  DriverError,
  LiveSetting,
  DriverEvent,
  HeadlessProcess,
  PromptInput,
  SessionLost,
  StartSpec,
} from "../src/headless/Driver.ts";
import { type FakeDriverOptions, makeFakeDriver } from "./fakeDriver.ts";

/** How a harness differs from the others, as its driver shows it. Each is a row of the table. */
export interface HarnessFacts {
  /**
   * A delivered prompt starts the turn: the driver reports `turn-started` before the harness
   * says anything (Claude, whose Turn ledger comes from its hooks).
   */
  readonly turnStartsOnPrompt: boolean;
  /** A TUI joins the headless process at its `attachEndpoint` (Codex, ADR-0012). */
  readonly sharesProcess: boolean;
  /**
   * The settings `regent set` changes on the running process (`clearEffort` for a cleared
   * effort, #808); the Supervisor restarts it for any other.
   */
  readonly liveSettings: ReadonlyArray<LiveSetting>;
  /**
   * A child's own question (Claude's AskUserQuestion, Codex's `request_user_input`) is answered
   * by pointing it to `regent_ask` (#51). pi has no native question: its extension dialogs are
   * cancelled and reported for every Thread.
   */
  readonly redirectsChildQuestions: boolean;
  /**
   * An interrupt clears the prompts queued behind the running turn, and the driver reports each
   * dropped (pi's `clear_queue`, Codex's `thread/queue/delete`). Claude's driver leaves them to
   * Claude, which runs them after the interrupt.
   */
  readonly dropsQueuedPromptsOnInterrupt: boolean;
  /**
   * The id the harness records with each prompt and steer, rebuilt from the delivery id alone
   * (ADR-0017): Claude's message `uuid`, Codex's `clientUserMessageId`. pi records none.
   */
  readonly promptId: ((deliveryId: string) => string) | undefined;
  /**
   * The harness answers each prompt and steer (pi's RPC reply, Codex's JSON-RPC reply), so it can
   * refuse one or leave it unanswered after its send (ADR-0017). Claude's input stream takes
   * every prompt with no reply.
   */
  readonly answersWrites: boolean;
  /**
   * The session takes an edited role's instructions live (`setRoleInstructions`, #848): OpenCode's
   * instructions entry. Codex takes instructions only when a thread starts or resumes.
   */
  readonly liveRoleInstructions: boolean;
}

export const CLAUDE_FACTS: HarnessFacts = {
  turnStartsOnPrompt: true,
  sharesProcess: false,
  liveSettings: ["model", "permissionMode", "effort"],
  redirectsChildQuestions: true,
  dropsQueuedPromptsOnInterrupt: false,
  promptId: claudePromptUuid,
  liveRoleInstructions: false,
  answersWrites: false,
};

export const CODEX_FACTS: HarnessFacts = {
  turnStartsOnPrompt: false,
  sharesProcess: true,
  liveSettings: ["effort"],
  redirectsChildQuestions: true,
  dropsQueuedPromptsOnInterrupt: true,
  promptId: codexPromptId,
  liveRoleInstructions: false,
  answersWrites: true,
};

export const OPENCODE_FACTS: HarnessFacts = {
  turnStartsOnPrompt: false,
  sharesProcess: true,
  liveSettings: ["model", "permissionMode", "effort", "clearEffort"],
  redirectsChildQuestions: true,
  dropsQueuedPromptsOnInterrupt: true,
  promptId: openCodePromptRef,
  liveRoleInstructions: true,
  answersWrites: true,
};

export const PI_FACTS: HarnessFacts = {
  turnStartsOnPrompt: false,
  sharesProcess: false,
  liveSettings: ["effort", "clearEffort"],
  redirectsChildQuestions: false,
  dropsQueuedPromptsOnInterrupt: true,
  promptId: undefined,
  liveRoleInstructions: false,
  answersWrites: true,
};

let deliveries = 0;
/**
 * A prompt for a delivery of its own, as the Supervisor hands one to a driver. Its send is
 * recorded at once unless `handOver` says otherwise.
 */
export const delivering = (
  text: string,
  handOver: Effect.Effect<void, DriverError> = Effect.void,
): PromptInput => {
  deliveries++;
  return { deliveryId: `delivery:test-${deliveries}`, text, handOver: () => handOver };
};

/**
 * The prompt of a Message whose author selected `skills`, as the Daemon composes it: each is the
 * next `@name` in `body`, or the next `@name` with a file.
 */
export const selecting = (
  body: string,
  ...skills: ReadonlyArray<string | SelectedSkill>
): PromptInput => {
  let from = 0;
  const mentions = skills.map((skill) => {
    const { name, path } = typeof skill === "string" ? { name: skill, path: undefined } : skill;
    const start = body.indexOf(`@${name}`, from);
    from = start + name.length + 1;
    const at = { kind: "skill" as const, target: name, start, end: from };
    return path === undefined ? at : { ...at, path };
  });
  const sent = [{ sender: "human", body, mentions: encodeMentions(mentions) }];
  const skill = formatSkill(sent, new Map(), "alpha");
  const selection = formatSkills(sent, new Map(), "alpha");
  return {
    ...delivering(formatPrompt(sent, new Map(), "alpha")),
    ...(skill === undefined ? {} : { skill }),
    ...(selection === undefined ? {} : { skills: selection }),
  };
};

/** The fake driver's trait options that make it behave as a harness with these facts. */
export const fakeTraits = (facts: HarnessFacts): FakeDriverOptions => ({
  startsTurnOnPrompt: facts.turnStartsOnPrompt,
  sharesProcess: facts.sharesProcess,
  liveSettings: facts.liveSettings,
  noAskRedirect: !facts.redirectsChildQuestions,
  dropsQueuedPromptsOnInterrupt: facts.dropsQueuedPromptsOnInterrupt,
  liveRoleInstructions: facts.liveRoleInstructions,
  ...(facts.promptId === undefined ? {} : { promptId: facts.promptId }),
});

/** What the harness was launched with, as the harness reads its launch. */
export interface Launched {
  readonly model: string | undefined;
  /** The session it was told to resume, if any. */
  readonly resumed: string | undefined;
  /** The role's `[launch] args` as they reached the harness. */
  readonly roleArgs: ReadonlyArray<string>;
}

/** One driver, started through its interface, with its harness played by the test. */
export interface ScriptedDriver {
  readonly start: (
    spec?: Partial<StartSpec>,
  ) => Effect.Effect<HeadlessProcess, DriverError | SessionLost, Scope.Scope>;
  /** A session this harness could resume, named as it names one. */
  readonly sessionRef: string;
  /** The session has a conversation the harness can resume. */
  readonly seedSession: (sessionRef: string) => Effect.Effect<void>;
  /** The session's transcript or file is gone. */
  readonly loseSession: (sessionRef: string) => Effect.Effect<void>;
  /**
   * The harness runs this model when its launch names none, and reports it as it starts. Set
   * before `start`: pi and Codex report their model only as the session opens.
   */
  readonly defaultModel: (model: string) => Effect.Effect<void>;
  /** How the newest process was launched. */
  readonly launched: Effect.Effect<Launched>;
  /** Waits until the harness has received this many prompts and steers, and returns them all. */
  readonly received: (count: number) => Effect.Effect<{
    readonly prompts: ReadonlyArray<string>;
    readonly steers: ReadonlyArray<string>;
  }>;
  /** The ids the newest process's harness recorded with its prompts and steers, in order. */
  readonly promptIds: Effect.Effect<ReadonlyArray<string>>;
  readonly interrupts: Effect.Effect<number>;
  readonly harness: {
    /** Under `answersWrites`: how the harness answers its next prompt or steer. */
    readonly answers?: {
      /** It refuses it, and holds nothing of it. */
      readonly refuseNext: Effect.Effect<void>;
      /** It takes it and never answers. */
      readonly withholdNext: Effect.Effect<void>;
    };
    /** The harness starts working on what it was given. */
    readonly beginTurn: Effect.Effect<void>;
    /** The harness finishes its turn, naming the prompts it consumed. */
    readonly endTurn: (finalText: string, promptRefs: ReadonlyArray<string>) => Effect.Effect<void>;
    /** The harness stops its turn for the interrupt it got. */
    readonly endInterruptedTurn: Effect.Effect<void>;
    /** The harness reads a steer into its running turn. */
    readonly readSteer: (ref: string) => Effect.Effect<void>;
    /** The harness asks a person a question of its own, and returns what it was told. */
    readonly ask: (question: string) => Effect.Effect<string>;
    readonly exit: (code: number) => Effect.Effect<void>;
  };
}

export interface DriverEntry {
  readonly name: string;
  readonly facts: HarnessFacts;
  /** A role's `[launch] args` that this harness accepts. */
  readonly roleArgs: ReadonlyArray<string>;
  readonly script: Effect.Effect<ScriptedDriver, never, Scope.Scope>;
}

type EventOf<T extends DriverEvent["type"]> = Extract<DriverEvent, { readonly type: T }>;

/** A process's events as the test takes them: each in turn, or all once they end. */
export const watchEvents = Effect.fn("watchEvents")(function* (process: HeadlessProcess) {
  const queue = yield* Queue.unbounded<DriverEvent, Cause.Done>();
  const seen: Array<DriverEvent> = [];
  const reader = yield* process.events.pipe(
    Stream.runForEach((event) =>
      Effect.suspend(() => {
        seen.push(event);
        return Queue.offer(queue, event);
      }),
    ),
    Effect.ensuring(Queue.end(queue)),
    Effect.forkScoped,
  );
  /** Takes events until one of this type, and returns it. Dies if the events end first. */
  const next = <T extends DriverEvent["type"]>(type: T): Effect.Effect<EventOf<T>> =>
    Queue.take(queue).pipe(
      Effect.catch(() => Effect.die(new Error(`The events ended before a ${type} event`))),
      Effect.flatMap((event) =>
        event.type === type ? Effect.succeed(event as EventOf<T>) : next(type),
      ),
    );
  return {
    next,
    /** Waits for the events to end, and returns every one. */
    all: Fiber.join(reader).pipe(Effect.as(seen as ReadonlyArray<DriverEvent>)),
  };
});

/**
 * The fake driver, made from a harness's facts as the daemon tests make it, with the test playing
 * its harness through the fake's own controls.
 */
export const scriptFake = (facts: HarnessFacts): Effect.Effect<ScriptedDriver> =>
  Effect.sync(() => {
    const traits = fakeTraits(facts);
    const fakes = makeFakeDriver(traits);
    const latest = (play: (process: typeof fakes.latest) => Effect.Effect<void>) =>
      Effect.suspend(() => play(fakes.latest));
    let defaultModel: string | undefined;
    return {
      sessionRef: "33333333-3333-3333-3333-333333333333",
      start: (spec = {}) =>
        fakes.driver
          .start({
            threadId: "thread-1",
            cwd: "/fake/cwd",
            model: "model-1",
            permissionMode: "manual",
            sessionRef: undefined,
            mustResume: false,
            launchArgs: [],
            env: {},
            ...spec,
          })
          .pipe(
            Effect.tap(() =>
              defaultModel === undefined || fakes.latest.spec.model !== undefined
                ? Effect.void
                : fakes.latest.reportModel(defaultModel),
            ),
          ),
      seedSession: () => Effect.void,
      loseSession: (sessionRef) => Effect.sync(() => fakes.loseSession(sessionRef)),
      defaultModel: (model) =>
        Effect.sync(() => {
          defaultModel = model;
        }),
      launched: Effect.sync(() => ({
        model: fakes.latest.spec.model,
        resumed: fakes.latest.spec.sessionRef,
        roleArgs: fakes.latest.spec.launchArgs,
      })),
      // The fake records each one before its call returns.
      received: () =>
        Effect.sync(() => ({
          prompts: [...fakes.latest.prompts],
          steers: fakes.latest.steers.map((steer) => steer.text),
        })),
      // The fake's refs stand for the ids, when it derives them as its harness does.
      promptIds: Effect.sync(() =>
        traits.promptId === undefined
          ? []
          : [...fakes.latest.promptRefs, ...fakes.latest.steers.map((steer) => steer.ref)],
      ),
      interrupts: Effect.sync(() => fakes.latest.interrupts),
      harness: {
        // The fake plays its driver, so it fails the write as its driver would.
        ...(facts.answersWrites
          ? {
              answers: {
                refuseNext: Effect.sync(() => fakes.failNextWrites(1, "refused")),
                withholdNext: Effect.sync(() => fakes.failNextWrites(1, "after-send")),
              },
            }
          : {}),
        // Under `startsTurnOnPrompt` the prompt already opened the turn, and the harness starting
        // on it adds nothing, as the Claude driver opens a turn once.
        beginTurn: latest((process) =>
          traits.startsTurnOnPrompt ? Effect.void : process.startTurn,
        ),
        endTurn: (finalText, promptRefs) =>
          latest((process) => process.result({ outcome: "completed", finalText, promptRefs })),
        endInterruptedTurn: latest((process) => process.endTurn("interrupted")),
        readSteer: (ref) => latest((process) => process.readSteer(ref)),
        ask: (question) => Effect.suspend(() => fakes.latest.ask(question)),
        exit: (code) => latest((process) => process.exit(code)),
      },
    };
  });
