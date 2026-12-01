/**
 * The test world: the production Daemon composition on fake ports, booted on a temporary state
 * directory and driven over its socket. Scenario helpers and socket-level tests build on it.
 * Results are `any` because the wire is untyped until the command catalogue (#99) types it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The world writes real config and Project files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import {
  composeDaemon,
  type DaemonModuleSet,
  type DaemonPorts,
  moduleList,
} from "../src/daemon/composition.ts";
import type { ModuleFactory } from "../src/engine/Module.ts";
import { makeClaudeHarness } from "../src/claude/harness.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import type { HarnessDefinition, HarnessName } from "../src/harness/HarnessDefinition.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makePiHarness } from "../src/pi/harness.ts";
import type { HeadlessDriver } from "../src/headless/Driver.ts";
import type { Versions } from "../src/protocol.ts";
import { type FakeDriverOptions, type FakeProcess, makeFakeDriver } from "./fakeDriver.ts";
import { type FakeHiddenTuiOptions, makeFakeHiddenTui } from "./fakeHiddenTui.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { makeFakeLayout } from "./fakeLayout.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

export type FakeDriver = ReturnType<typeof makeFakeDriver>;

export interface WorldFakes {
  readonly pi: FakeDriver;
  readonly claude: FakeDriver;
  readonly codex: FakeDriver;
}

export interface WorldOptions {
  /**
   * Project files by name: the TOML after the `root` line, which points at a directory of the
   * Project's name under the world's root. Defaults to no Projects.
   */
  readonly projects?: Readonly<Record<string, string>>;
  /** The contents of `config.toml`. */
  readonly config?: string;
  /** Role files, by name. */
  readonly roles?: Readonly<Record<string, string>>;
  /** Options for each fake Driver. Claude's process starts a turn on a prompt unless these say not. */
  readonly pi?: FakeDriverOptions;
  readonly claude?: FakeDriverOptions;
  readonly codex?: FakeDriverOptions;
  /** The Drivers the registry runs, picked from the fakes. Defaults to each Harness's own fake. */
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
  /** Transcript tips from the start, for a Daemon that resumes a session as it boots. */
  readonly transcriptTips?: Readonly<Record<string, number>>;
  readonly hiddenTui?: FakeHiddenTuiOptions;
  readonly workspaces?: DaemonPorts["workspaces"];
  /** Reuse a root (config and Projects) and state directory, to boot a second Daemon on them. */
  readonly root?: string;
  readonly stateDir?: string;
  /** Changes composed modules in place, such as wrapping the engine one of them reports to. */
  readonly instrument?: (modules: DaemonModuleSet) => DaemonModuleSet;
  /** Test probe modules, run after the Daemon's own. */
  readonly probes?: ReadonlyArray<ModuleFactory>;
  /** Plays an older or newer Daemon, and connects as a client of the same versions. */
  readonly versions?: Versions;
}

/** The `claude` on a test machine's PATH: a hidden TUI's command line names it; nothing runs it. */
export const FAKE_CLAUDE = "/fake/bin/claude";

/**
 * The built-in registry entries on the test machine: the real facts, with Claude at a fake path
 * and its transcripts where the test puts them, and a `pi` that loads no Adapter, since its TUI
 * never runs (tests load regent's extension into a fake pi instead).
 */
const testMachineHarnesses = (
  transcriptOf: ((sessionRef: string) => string) | undefined,
): ReadonlyArray<HarnessDefinition> => [
  makeClaudeHarness({
    findClaude: () => FAKE_CLAUDE,
    transcriptPath: (_env, _cwd, sessionRef) =>
      transcriptOf?.(sessionRef) ?? `/fake/transcripts/${sessionRef}.jsonl`,
  }),
  makePiHarness({ extensionPath: null }),
  CODEX_HARNESS,
];

let counter = 0;
/** A command id no other command in the test run has. */
export const nextCommandId = () => `cmd-${++counter}`;

/** A dispatch reply's result, or the reply itself when it is a rejection. */
const resultOf = (reply: unknown): unknown =>
  "error" in (reply as object) ? reply : (reply as { result: unknown }).result;

export const makeWorld = (options: WorldOptions = {}) =>
  Effect.gen(function* () {
    const root = options.root ?? (yield* tempStateDir);
    const stateDir = options.stateDir ?? (yield* tempStateDir);
    const configDir = NodePath.join(root, "config");
    /** The directory of a Project, or any other directory under the root. */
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
      pi: makeFakeDriver(options.pi),
      claude: makeFakeDriver({ startsTurnOnPrompt: true, ...options.claude }),
      codex: makeFakeDriver(options.codex),
    };
    const drivers = options.drivers?.(fakes) ?? {
      pi: fakes.pi.driver,
      claude: fakes.claude.driver,
      codex: fakes.codex.driver,
    };
    /**
     * When each session's transcript last had an entry, as the test sets it: the fake processes
     * write no transcripts, so every Harness that reads its tip reads it here.
     */
    const tips = new Map<string, number>(Object.entries(options.transcriptTips ?? {}));
    const builtIn = testMachineHarnesses(options.transcriptOf);
    const definitions = (options.definitions?.(builtIn) ?? builtIn).map(
      (definition): HarnessDefinition =>
        definition.transcript === undefined
          ? definition
          : {
              ...definition,
              transcript: {
                ...definition.transcript,
                tip: (spec) => Effect.sync(() => tips.get(spec.sessionRef)),
              },
            },
    );
    const layout = makeFakeLayout();
    const tui = makeFakeHiddenTui(options.hiddenTui);
    const notifier = makeFakeNotifier();
    const composed = composeDaemon({
      configDir,
      harnesses: makeHarnessRegistry({ definitions, drivers }),
      layout: layout.layout,
      hiddenTui: tui.hiddenTui,
      notify: notifier.notify,
      ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
    });
    const modules = [
      ...moduleList(options.instrument?.(composed) ?? composed),
      ...(options.probes ?? []),
    ];
    const versions = options.versions === undefined ? {} : { versions: options.versions };
    const daemon = yield* bootDaemon({ stateDir, modules, ...versions });
    const client = yield* connect(daemon.socketPath, options.versions);

    /** A dispatch's whole reply: its result and whether it replayed, or the error frame. */
    const dispatchReply = (
      type: string,
      payload: unknown,
      threadId?: string,
      commandId = nextCommandId(),
    ) =>
      client.dispatch({
        commandId,
        type,
        ...(threadId === undefined ? {} : { threadId }),
        payload,
      });
    /** A dispatch's result, or the error frame when it was rejected. */
    const dispatch = (type: string, payload: unknown, threadId?: string, commandId?: string) =>
      dispatchReply(type, payload, threadId, commandId).pipe(
        Effect.map((reply) => resultOf(reply) as any),
      );
    const query = (name: string, input: unknown) =>
      client.call({ type: "query", name, input }).pipe(Effect.map((value) => value as any));
    /** A query that returns the error frame instead of failing, for asserting rejections. */
    const tryQuery = (name: string, input: unknown) =>
      query(name, input).pipe(
        Effect.catchTags({
          CallFailed: (failed) => Effect.succeed({ error: failed.error } as any),
        }),
      );

    const regent = {
      /** A Message from Ben. */
      send: (threadId: string, body: string, deliveryMode?: string) =>
        dispatch(
          "message.send",
          { body, ...(deliveryMode === undefined ? {} : { deliveryMode }) },
          threadId,
        ),
      archive: (threadId: string) => dispatch("thread.archive", {}, threadId),
      show: (threadId: string) => query("thread.show", { ref: threadId }),
      peek: (threadId: string) => client.subscribe("thread.peek", { threadId }),
      attention: (all = false) =>
        query("attention.list", { all }).pipe(Effect.map((list) => list.items as Array<any>)),
      /** Each recent Message as [body, outcome, status], oldest first. */
      messages: (threadId: string) =>
        query("thread.show", { ref: threadId }).pipe(
          Effect.map((detail) =>
            [...detail.recentMessages]
              .reverse()
              .map((message: any) => [message.body, message.outcome, message.status]),
          ),
        ),
    };

    /** The newest process of a Thread on `fake`, once it has one. */
    const processOf = (fake: FakeDriver, threadId: string) =>
      Effect.gen(function* () {
        yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === threadId));
        return fake.processes.findLast((p) => p.spec.threadId === threadId)!;
      });

    /**
     * Wakes a Thread with a Message from Ben, so it has a live process, a Lease, and a prompt.
     * A process that has exited does not count, so this wakes a Thread whose process died.
     */
    const wake = (fake: FakeDriver, threadId: string, body = "Start.") =>
      Effect.gen(function* () {
        yield* regent.send(threadId, body);
        const live = () =>
          fake.processes.findLast(
            (p) => p.spec.threadId === threadId && !p.exited && p.prompts.length > 0,
          );
        yield* waitFor(() => live() !== undefined);
        return live()!;
      });

    /** The Adapter of a running process, as the channel server or pi extension makes it. */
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
      dir,
      writeProject,
      writeConfig,
      writeRole,
      ...fakes,
      layout,
      tui,
      notifier,
      /** The module factories the Daemon booted with, in order. */
      modules,
      client,
      dispatchReply,
      dispatch,
      query,
      tryQuery,
      subscribe: client.subscribe,
      regent,
      processOf,
      wake,
      linkOf,
      /** Something wrote to the session's transcript at `at`. */
      setTranscriptTip: (sessionRef: string, at: number) => {
        tips.set(sessionRef, at);
      },
    };
  });
