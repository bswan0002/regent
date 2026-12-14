/**
 * The test world: the production daemon composition on fake ports, booted on a temporary state
 * directory and driven over its socket. Scenario helpers and socket-level tests build on it.
 * Operations are named by their catalogue name (`catalogue.ts`) or given as declared operations;
 * results are typed by their Schemas.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The world writes real config and project files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import * as Verbs from "../src/client/Verbs.ts";
import {
  composeDaemon,
  type DaemonModuleSet,
  type DaemonPorts,
  moduleList,
} from "../src/daemon/composition.ts";
import type { ModuleFactory } from "../src/engine/Module.ts";
import { makeClaudeHarness } from "../src/claude/harness.ts";
import { makeCodexHarness } from "../src/codex/harness.ts";
import { makeOpenCodeHarness } from "../src/opencode/harness.ts";
import type {
  DeliveryFinding,
  HarnessDefinition,
  HarnessName,
  SentDelivery,
} from "../src/harness/HarnessDefinition.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makePiHarness } from "../src/pi/harness.ts";
import { newPiSessionFile } from "../src/pi/sessionFile.ts";
import type { DriverError, HeadlessDriver } from "../src/headless/Driver.ts";
import type { HookRunner } from "../src/hooks/HookRunner.ts";
import type { WaitRunner } from "../src/waits/WaitRunner.ts";
import type {
  CommandOperation,
  InputOf,
  PayloadOf,
  QueryOperation,
  StreamOperation,
} from "../src/engine/Operation.ts";
import type { Versions } from "../src/protocol.ts";
import type { ThreadArchive } from "../src/threads/operations.ts";
import {
  CLAUDE_FACTS,
  CODEX_FACTS,
  fakeTraits,
  OPENCODE_FACTS,
  PI_FACTS,
} from "./driverContract.ts";
import { type FakeDriverOptions, type FakeProcess, makeFakeDriver } from "./fakeDriver.ts";
import { makeFakeHookRunner } from "./fakeHookRunner.ts";
import { makeFakeWaitRunner } from "./fakeWaitRunner.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { makeFakeLayout } from "./fakeLayout.ts";
import { catalogue } from "./catalogue.ts";
import { type CodexHome, makeCodexHome, makeScriptedAppServers } from "./scriptedCodex.ts";
import { makeScriptedOpenCodeServers } from "./scriptedOpenCode.ts";
import { bootDaemon, connect, isRejection, type Rejection, tempStateDir } from "./harness.ts";

export type FakeDriver = ReturnType<typeof makeFakeDriver>;

export interface WorldFakes {
  readonly pi: FakeDriver;
  readonly claude: FakeDriver;
  readonly codex: FakeDriver;
  readonly opencode: FakeDriver;
}

/**
 * What the test machine's harness record says of each delivery a settle asks about (#413).
 * Undefined: ask the registry entry's own reader, which reads nothing the fakes wrote.
 */
export type SettleScript = (
  delivery: SentDelivery,
) => DeliveryFinding | undefined | Effect.Effect<DeliveryFinding | undefined, DriverError>;

export interface WorldOptions {
  /**
   * Project files by name: the TOML after the `root` line, which points at a directory of the
   * project's name under the world's root. Defaults to no projects.
   */
  readonly projects?: Readonly<Record<string, string>>;
  /** The contents of `config.toml`. */
  readonly config?: string;
  /** Role files, by name. */
  readonly roles?: Readonly<Record<string, string>>;
  /** Options for each fake driver. Claude's process starts a turn on a prompt unless these say not. */
  readonly pi?: FakeDriverOptions;
  readonly claude?: FakeDriverOptions;
  readonly codex?: FakeDriverOptions;
  readonly opencode?: FakeDriverOptions;
  /** The drivers the registry runs, picked from the fakes. Defaults to each harness's own fake. */
  readonly drivers?: (fakes: WorldFakes) => Readonly<Record<HarnessName, HeadlessDriver>>;
  /**
   * Harness definitions for the registry, from the test machine's built-in ones. Defaults to
   * those.
   */
  readonly definitions?: (
    builtIn: ReadonlyArray<HarnessDefinition>,
  ) => ReadonlyArray<HarnessDefinition>;
  /**
   * Where each Claude session's transcript is, for a test that writes it as Claude Code does.
   * Defaults to a path under `/fake/transcripts`, which holds nothing.
   */
  readonly transcriptOf?: (sessionRef: string) => string;
  /**
   * The settle verdicts from the start, for a daemon that settles as it boots. Defaults to
   * `unread` for every delivery: the fakes leave no record, and unread puts a delivery back as
   * it was before settling.
   */
  readonly settle?: SettleScript;
  /** Transcript tips from the start, for a daemon that resumes a session as it boots. */
  readonly transcriptTips?: Readonly<Record<string, number>>;
  /**
   * Codex's queue and rollouts, which its evidence reader asks a scripted app-server about. A
   * fresh, empty one by default. Pass one in to keep it across a restart.
   */
  readonly codexHome?: CodexHome;
  readonly workspaces?: DaemonPorts["workspaces"];
  /** Where pull request badges read GitHub (#792), such as a fake `gh`. Defaults to nowhere. */
  readonly github?: DaemonPorts["github"];
  /** Reuse a root (config and projects) and state directory, to boot a second daemon on them. */
  readonly root?: string;
  readonly stateDir?: string;
  /** Changes composed modules in place, such as wrapping the engine one of them reports to. */
  readonly instrument?: (modules: DaemonModuleSet) => DaemonModuleSet;
  /** Test probe modules, run after the daemon's own. */
  readonly probes?: ReadonlyArray<ModuleFactory>;
  /** Runs hooks for real instead of on the fake runner, which then records nothing. */
  readonly hookRunner?: HookRunner;
  /** Runs waits' commands for real instead of on the fake runner, which then records nothing. */
  readonly waitRunner?: WaitRunner;
  /** Plays an older or newer daemon, and connects as a client of the same versions. */
  readonly versions?: Versions;
  /** A smaller engine stream buffer, for a reader that falls behind. */
  readonly streamBuffer?: number;
  /** Plays a daemon run from this root, such as an installed build (#555, #590). */
  readonly daemonRoot?: string;
}

/**
 * The built-in registry entries on the test machine: the real facts, with Claude's transcripts
 * where the test puts them, and a `pi` that loads no adapter, since its TUI never runs (tests
 * load regent's extension into a fake pi instead), and whose agent directory, where a session
 * born in its TUI is named, is `piAgentDir`; and a `codex` whose evidence reader asks a scripted
 * app-server over `codexHome`.
 */
const testMachineHarnesses = (
  transcriptOf: ((sessionRef: string) => string) | undefined,
  piAgentDir: string,
  codexHome: CodexHome,
): ReadonlyArray<HarnessDefinition> => [
  makeClaudeHarness({
    transcriptPath: (_env, _cwd, sessionRef) =>
      transcriptOf?.(sessionRef) ?? `/fake/transcripts/${sessionRef}.jsonl`,
  }),
  makePiHarness({
    extensionPath: null,
    newSessionFile: (spec) =>
      newPiSessionFile({
        ...spec,
        env: {
          ...spec.env,
          PI_CODING_AGENT_DIR: piAgentDir,
          PI_CODING_AGENT_SESSION_DIR: undefined,
        },
      }),
  }),
  // The scripted servers have no native database. Never look in the developer’s home.
  {
    ...makeCodexHarness({ appServer: makeScriptedAppServers(codexHome).factory }),
    history: undefined,
  },
  { ...makeOpenCodeHarness({ server: makeScriptedOpenCodeServers().factory }), history: undefined },
];

let counter = 0;
/** A command id no other command in the test run has. */
export const nextCommandId = () => `cmd-${++counter}`;

type Commands = typeof catalogue.commands;
type Queries = typeof catalogue.queries;
type Streams = typeof catalogue.streams;
// `Extract`, not an intersection with the base type, whose `any` result would swallow the real one.
type CommandOf<N> = Extract<N extends keyof Commands ? Commands[N] : N, CommandOperation>;
type QueryOf<N> = Extract<N extends keyof Queries ? Queries[N] : N, QueryOperation>;
type StreamOf<N> = Extract<N extends keyof Streams ? Streams[N] : N, StreamOperation>;

const commandOf = <N extends keyof Commands | CommandOperation>(named: N) =>
  (typeof named === "string" ? catalogue.commands[named as keyof Commands] : named) as CommandOf<N>;
const queryOf = <N extends keyof Queries | QueryOperation>(named: N) =>
  (typeof named === "string" ? catalogue.queries[named as keyof Queries] : named) as QueryOf<N>;
const streamOf = <N extends keyof Streams | StreamOperation>(named: N) =>
  (typeof named === "string" ? catalogue.streams[named as keyof Streams] : named) as StreamOf<N>;

export const makeWorld = (options: WorldOptions = {}) =>
  Effect.gen(function* () {
    const root = options.root ?? (yield* tempStateDir);
    const stateDir = options.stateDir ?? (yield* tempStateDir);
    const configDir = NodePath.join(root, "config");
    /** The directory of a project, or any other directory under the root. */
    const dir = (name: string) => {
      const path = NodePath.join(root, name);
      NodeFS.mkdirSync(path, { recursive: true });
      return path;
    };
    const writeProject = (name: string, toml: string) => {
      NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(configDir, "projects", `${name}.toml`),
        `root = "${dir(name)}"\n${toml}`,
      );
    };
    const writeConfig = (toml: string) => {
      NodeFS.mkdirSync(configDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), toml);
    };
    const writeRole = (name: string, toml: string) => {
      NodeFS.mkdirSync(NodePath.join(configDir, "roles"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(configDir, "roles", `${name}.toml`), toml);
    };
    for (const sub of ["projects", "roles"]) {
      NodeFS.mkdirSync(NodePath.join(configDir, sub), { recursive: true });
    }
    for (const [name, toml] of Object.entries(options.projects ?? {})) writeProject(name, toml);
    if (options.config !== undefined) writeConfig(options.config);
    for (const [name, toml] of Object.entries(options.roles ?? {})) writeRole(name, toml);

    const fakes: WorldFakes = {
      pi: makeFakeDriver({ ...fakeTraits(PI_FACTS), ...options.pi }),
      claude: makeFakeDriver({ ...fakeTraits(CLAUDE_FACTS), ...options.claude }),
      codex: makeFakeDriver({ ...fakeTraits(CODEX_FACTS), ...options.codex }),
      opencode: makeFakeDriver({ ...fakeTraits(OPENCODE_FACTS), ...options.opencode }),
    };
    const drivers = options.drivers?.(fakes) ?? {
      pi: fakes.pi.driver,
      claude: fakes.claude.driver,
      codex: fakes.codex.driver,
      opencode: fakes.opencode.driver,
    };
    /**
     * When each session's transcript last had an entry, as the test sets it: the fake processes
     * write no transcripts, so every harness that reads its tip reads it here.
     */
    const tips = new Map<string, number>(Object.entries(options.transcriptTips ?? {}));
    let settle: SettleScript = options.settle ?? (() => "unread");
    const codexHome = options.codexHome ?? makeCodexHome();
    const builtIn = testMachineHarnesses(
      options.transcriptOf,
      NodePath.join(root, "pi-agent"),
      codexHome,
    );
    const definitions = (options.definitions?.(builtIn) ?? builtIn).map(
      (definition): HarnessDefinition => ({
        ...definition,
        ...(definition.transcript === undefined
          ? {}
          : {
              transcript: {
                ...definition.transcript,
                tip: (spec) => Effect.sync(() => tips.get(spec.sessionRef)),
              },
            }),
        evidence: (spec) =>
          Effect.gen(function* () {
            const own: Readonly<Record<string, DeliveryFinding>> =
              definition.evidence === undefined ? {} : yield* definition.evidence(spec);
            const verdicts: Record<string, DeliveryFinding> = {};
            for (const delivery of spec.deliveries) {
              const scripted = settle(delivery);
              const verdict = Effect.isEffect(scripted) ? yield* scripted : scripted;
              const chosen = verdict ?? own[delivery.deliveryId];
              if (chosen !== undefined) verdicts[delivery.deliveryId] = chosen;
            }
            return verdicts;
          }),
      }),
    );
    const layout = makeFakeLayout();
    const notifier = makeFakeNotifier();
    const hooks = makeFakeHookRunner();
    const waits = makeFakeWaitRunner();
    const composed = composeDaemon({
      configDir,
      harnesses: makeHarnessRegistry({ definitions, drivers }),
      layout: layout.layout,
      hooks: options.hookRunner ?? hooks.runner,
      waits: options.waitRunner ?? waits.runner,
      ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
      ...(options.github === undefined ? {} : { github: options.github }),
    });
    const modules = [
      ...moduleList(options.instrument?.(composed) ?? composed),
      ...(options.probes ?? []),
    ];
    const versions = options.versions === undefined ? {} : { versions: options.versions };
    const daemon = yield* bootDaemon({
      stateDir,
      modules: [...modules, notifier.module],
      ...versions,
      ...(options.streamBuffer === undefined ? {} : { streamBuffer: options.streamBuffer }),
      ...(options.daemonRoot === undefined ? {} : { root: options.daemonRoot }),
    });
    const client = yield* connect(daemon.socketPath, options.versions);

    const addressed = (threadId?: string, commandId = nextCommandId()) => ({
      commandId,
      ...(threadId === undefined ? {} : { threadId }),
    });
    /** A dispatch's whole reply: its result and whether it replayed, or the error frame. */
    const dispatchReply = <N extends keyof Commands | CommandOperation>(
      named: N,
      payload: PayloadOf<CommandOf<N>>,
      threadId?: string,
      commandId?: string,
    ) => client.tryDispatch(commandOf(named), payload, addressed(threadId, commandId));
    /** A dispatch's result. A rejection fails with `CallFailed`; `tryDispatch` returns it. */
    const dispatch = <N extends keyof Commands | CommandOperation>(
      named: N,
      payload: PayloadOf<CommandOf<N>>,
      threadId?: string,
      commandId?: string,
    ) => client.dispatch(commandOf(named), payload, addressed(threadId, commandId));
    /** A dispatch's result, or the error frame when it was rejected. */
    const tryDispatch = <N extends keyof Commands | CommandOperation>(
      named: N,
      payload: PayloadOf<CommandOf<N>>,
      threadId?: string,
      commandId?: string,
    ) =>
      dispatchReply(named, payload, threadId, commandId).pipe(
        Effect.map((reply) => (isRejection(reply) ? reply : reply.result)),
      );
    const query = <N extends keyof Queries | QueryOperation>(
      named: N,
      input: InputOf<QueryOf<N>>,
    ) => client.query(queryOf(named), input);
    /** A query that returns the error frame instead of failing, for asserting rejections. */
    const tryQuery = <N extends keyof Queries | QueryOperation>(
      named: N,
      input: InputOf<QueryOf<N>>,
    ) =>
      query(named, input).pipe(
        Effect.catchTags({
          CallFailed: (failed) => Effect.succeed<Rejection>({ error: failed.error }),
        }),
      );
    const subscribe = <N extends keyof Streams | StreamOperation>(
      named: N,
      input: InputOf<StreamOf<N>>,
    ) => client.subscribe(streamOf(named), input);

    /**
     * Queries, and an archive as the user, which older tests dispatch straight to the daemon. Verbs,
     * archive and rename among them, run through `verbs` (#249).
     */
    const regent = {
      archive: (threadId: string, payload: PayloadOf<typeof ThreadArchive> = {}) =>
        dispatch("thread.archive", payload, threadId),
      show: (threadId: string) => query("thread.show", { ref: threadId }),
      peek: (threadId: string) => subscribe("thread.peek", { threadId }),
      attention: (all = false) =>
        query("attention.list", { all }).pipe(Effect.map((list) => list.items)),
      /** Each recent Message as [body, outcome, status], oldest first. */
      messages: (threadId: string) =>
        query("thread.show", { ref: threadId }).pipe(
          Effect.map((detail) =>
            [...detail.recentMessages]
              .reverse()
              .map((message) => [message.body, message.outcome, message.status]),
          ),
        ),
    };

    /** The verbs module over this world's daemon, as the user, a hook, or a running process's Thread. */
    const verbs = {
      human: Verbs.make({ kind: "human" }, () => Effect.succeed(client)),
      /** As a hook's run, on its own connection whose `hello` carries the run's credential. */
      hook: (credential: string) =>
        Verbs.make({ kind: "hook", credential }, (hello) => connect(daemon.socketPath, hello)),
      /** As the Thread, with the credentials its adapter would present in the process's session. */
      of: (process: FakeProcess) =>
        Verbs.make(
          {
            kind: "agent",
            threadId: process.spec.threadId,
            credentials: () => ({
              threadId: process.spec.threadId,
              token: process.spec.env["REGENT_TOKEN"]!,
              session: process.sessionRef,
            }),
          },
          () => Effect.succeed(client),
        ),
    };

    /**
     * The newest process of a Thread on `fake`, once the daemon has drained the work that starts
     * it. Dies when the drained daemon has started none.
     */
    const processOf = (fake: FakeDriver, threadId: string) =>
      Effect.gen(function* () {
        yield* daemon.drain();
        const found = fake.processes.findLast((p) => p.spec.threadId === threadId);
        if (found === undefined) {
          return yield* Effect.die(new Error(`No process started for Thread ${threadId}`));
        }
        return found;
      });

    /**
     * Wakes a Thread with a Message from the user, so it has a live process, a lease, and a prompt.
     * A process that has exited does not count, so this wakes a Thread whose process died.
     * Returns once the daemon has handled what the prompt set off, such as Claude's turn start.
     */
    const wake = (fake: FakeDriver, threadId: string, body = "Start.") =>
      Effect.gen(function* () {
        yield* verbs.human.send({ to: { ref: threadId }, body });
        yield* daemon.drain();
        const live = fake.processes.findLast(
          (p) => p.spec.threadId === threadId && !p.exited && p.prompts.length > 0,
        );
        if (live === undefined) {
          return yield* Effect.die(new Error(`Waking Thread ${threadId} prompted no live process`));
        }
        yield* live.handled;
        yield* daemon.drain();
        return live;
      });

    /** The adapter of a running process, as the channel server or pi extension makes it. */
    const linkOf = (
      process: FakeProcess,
      overrides: Partial<AgentLink.AgentLinkOptions> = {},
    ): Effect.Effect<AgentLink.AgentLink, never, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.sync(() =>
          AgentLink.make({
            socketPath: daemon.socketPath,
            threadId: process.spec.threadId,
            token: process.spec.env["REGENT_TOKEN"]!,
            harness: "pi",
            session: () => process.sessionRef,
            ...overrides,
          }),
        ),
        (link) => link.close,
      );

    return {
      root,
      stateDir,
      configDir,
      socketPath: daemon.socketPath,
      drain: daemon.drain,
      /** Completes once the daemon has answered a stop request and stops. */
      untilStop: daemon.untilStop,
      dir,
      writeProject,
      writeConfig,
      writeRole,
      ...fakes,
      codexHome,
      layout,
      notifier,
      hooks,
      waits,
      /** The module factories the daemon booted with, in order. */
      modules,
      client,
      dispatchReply,
      dispatch,
      tryDispatch,
      query,
      tryQuery,
      subscribe,
      regent,
      verbs,
      processOf,
      wake,
      linkOf,
      /** What the harness's record says of each delivery a settle asks about from now on. */
      settleWith: (script: SettleScript) => {
        settle = script;
      },
      /** Something wrote to the session's transcript at `at`. */
      setTranscriptTip: (sessionRef: string, at: number) => {
        tips.set(sessionRef, at);
      },
    };
  });
