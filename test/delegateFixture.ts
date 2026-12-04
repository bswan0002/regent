/**
 * Delegate scenario: one project (alpha) whose Threads default to pi, for delegate and
 * implicit-Reply tests driven over the socket as the CLI and adapters drive them (#48), with
 * helpers that play a Claude process's hooks and a pi turn.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures make real git repos and run the real hook script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import type { BatchView, RequestView } from "../src/requests/operations.ts";
import type { DelegateResult } from "../src/threads/operations.ts";
import type { FinishedDelegate } from "../src/workspaces/awaitWorkspace.ts";
import type { HookRunner } from "../src/hooks/HookRunner.ts";
import type { FakeDriverOptions, FakeProcess } from "./fakeDriver.ts";
import { tempStateDir } from "./harness.ts";
import { runHookScript } from "./hookScript.ts";
import { makeWorld } from "./world.ts";

const PI_MODEL = "openai-codex/gpt-6.2-sol";
const TEST_PATH = process.env["PATH"] ?? "";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface DelegateFixtureOptions {
  /** Extra lines for alpha's project file. */
  readonly project?: string;
  /** Other projects' files, by name, each under its own directory beside alpha. */
  readonly projects?: Readonly<Record<string, string>>;
  /** Role files, by name. */
  readonly roles?: Readonly<Record<string, string>>;
  /** Extra lines for `config.toml`. */
  readonly config?: string;
  /** Options for the fake pi driver. */
  readonly pi?: FakeDriverOptions;
  /**
   * Make alpha a git repo with one commit, or with `repos`, a multi-repo project: each named
   * directory under alpha is its own repo with one commit.
   */
  readonly git?: boolean | { readonly repos: ReadonlyArray<string> };
  /** The workspaces module's command timeout and extra command environment. */
  readonly workspaces?: {
    readonly timeoutMs?: number;
    readonly commandEnv?: Record<string, string>;
  };
  /** Runs hooks for real (`world.ts`). */
  readonly hookRunner?: HookRunner;
  /** Reuse these directories, to boot a second daemon on the first one's database. */
  readonly dirs?: { readonly root: string; readonly stateDir: string };
}

/** Runs git in `cwd` and returns its trimmed stdout. */
export const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();

export const initRepo = (dir: string) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  gitIn(dir, "init", "-q", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "hello\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-q", "-m", "init");
};

type AnyDelegate = DelegateResult | FinishedDelegate;

/** Field `key` of a tool reply's `key: value` lines. */
export const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

/** A delegate's result, the daemon's or the verb's, known to have one target. */
export const single = <R extends AnyDelegate>(result: R): Exclude<R, { children: unknown }> => {
  if ("children" in result)
    throw new Error(`Expected a single child, got batch ${result.batchId}.`);
  return result as Exclude<R, { children: unknown }>;
};

/** A delegate's result, the daemon's or the verb's, known to be a batch. */
const batch = <R extends AnyDelegate>(result: R): Extract<R, { children: unknown }> => {
  if (!("children" in result)) throw new Error("Expected a batch, got a single child.");
  return result as Extract<R, { children: unknown }>;
};

/** The delegate verb's batch, known to have started every target. */
export const startedBatch = (result: FinishedDelegate) => {
  const found = batch(result);
  const children = found.children.map((child) => {
    if ("failed" in child) throw new Error(`Expected every target to start: ${child.failed}`);
    return child;
  });
  return { ...found, children };
};

/** A lookup's result, known to be one Request. */
const oneRequest = (view: RequestView | BatchView): RequestView => {
  if ("requests" in view) throw new Error(`Expected a Request, got batch ${view.batchId}.`);
  return view;
};

/** A lookup's result, known to be a batch. */
const oneBatch = (view: RequestView | BatchView): BatchView => {
  if (!("requests" in view)) throw new Error(`Expected a batch, got Request ${view.id}.`);
  return view;
};

export const setupDelegate = (options: DelegateFixtureOptions = {}) =>
  Effect.gen(function* () {
    const root = options.dirs?.root ?? (yield* tempStateDir);
    const alpha = NodePath.join(root, "alpha");
    const fresh = !NodeFS.existsSync(alpha);
    const repos = typeof options.git === "object" ? options.git.repos : undefined;
    if (fresh && options.git !== undefined && options.git !== false) {
      if (repos === undefined) initRepo(alpha);
      else for (const repo of repos) initRepo(NodePath.join(alpha, repo));
    }
    const world = yield* makeWorld({
      root,
      ...(options.dirs === undefined ? {} : { stateDir: options.dirs.stateDir }),
      projects: {
        ...options.projects,
        alpha: `${repos === undefined ? "" : `repos = [${repos.map((repo) => `"${repo}"`).join(", ")}]\n`}${options.project ?? ""}\n[defaults]\nharness = "pi"\nmodel = "${PI_MODEL}"\n`,
      },
      ...(options.config === undefined ? {} : { config: options.config }),
      ...(options.roles === undefined ? {} : { roles: options.roles }),
      ...(options.pi === undefined ? {} : { pi: options.pi }),
      ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
      ...(options.hookRunner === undefined ? {} : { hookRunner: options.hookRunner }),
    });
    const { pi, claude, codex, dispatch, query } = world;

    /**
     * Queries, and the daemon commands no verb runs. Verbs run through `verbs` (#249): as the user,
     * `verbs.human`; as a Thread, `verbs.of(process)`.
     */
    const regent = {
      archive: world.regent.archive,
      show: (ref: string) => query("thread.show", { project: "alpha", ref }),
      list: () => query("thread.list", { project: "alpha" }).pipe(Effect.map((r) => r.threads)),
      requests: (all = false) =>
        query("request.list", { all }).pipe(Effect.map((list) => list.requests)),
      /** One Request, as `regent requests` shows it. */
      request: (requestId: string) =>
        query("request.get", { requestId }).pipe(Effect.map(oneRequest)),
      /** One batch, as `regent requests <batch>` shows it. */
      batch: (batchId: string) =>
        query("request.get", { requestId: batchId }).pipe(Effect.map(oneBatch)),
      inbox: () => query("human.inbox", { all: true }).pipe(Effect.map((list) => list.messages)),
      /** Waits until the Thread's workspace is no longer being created or removed. */
      settled: (threadId: string) =>
        world.subscribe("workspace.settled", { threadId }).pipe(
          Stream.runHead,
          Effect.map((first) => Option.getOrThrow(first)),
        ),
      /** The user's `regent workspace rm`. */
      removeWorkspace: (threadId: string, force = false) =>
        dispatch("workspace.remove", { force }, threadId),
      attention: () => world.regent.attention(true),
    };

    return {
      pi,
      claude,
      codex,
      notifier: world.notifier,
      layout: world.layout,
      hooks: world.hooks,
      regent,
      verbs: world.verbs,
      dispatch,
      query,
      /** The test's own daemon connection, as `regent attach --here` holds one. */
      client: world.client,
      subscribe: world.subscribe,
      drain: world.drain,
      socketPath: world.socketPath,
      wake: world.wake,
      processOf: world.processOf,
      linkOf: world.linkOf,
      root,
      configDir: world.configDir,
      stateDir: world.stateDir,
      writeRole: world.writeRole,
      alpha,
    };
  });

export type DelegateFixture = Effect.Success<ReturnType<typeof setupDelegate>>;

/** Plays one pi turn on a prompt it was handed: start, then end with `text`. */
export const piTurn = (
  process: FakeProcess,
  text: string,
  outcome: "completed" | "interrupted" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn(outcome, text);
    yield* process.handled;
  });

/**
 * Runs the plugin's hook script as Claude Code would, with `env` as the session's env. Resolves
 * with what it printed, which Claude Code reads as the hook's output.
 */
const runHook = (
  event: string,
  input: Record<string, unknown>,
  env: Readonly<Record<string, string>>,
): Effect.Effect<string> =>
  runHookScript(event, encodeJson(input), { PATH: TEST_PATH, ...env }).pipe(
    Effect.map(({ stdout }) => stdout),
  );

/** A headless Claude process's hooks: one turn is `prompt`, `stop`, then the SDK `result`. */
export const hooksOf = (process: FakeProcess) => {
  const fire = (event: string, input: Record<string, unknown> = {}) =>
    runHook(
      event,
      { session_id: process.sessionRef, hook_event_name: event, ...input },
      process.spec.env,
    );
  /** The `additionalContext` a `SessionStart` hook printed for Claude Code, if any. */
  const sessionStart = (source: string, sessionId = process.sessionRef) =>
    runHook(
      "SessionStart",
      { session_id: sessionId, hook_event_name: "SessionStart", source },
      process.spec.env,
    ).pipe(
      Effect.map((stdout) => {
        if (stdout === "") return undefined;
        const output = JSON.parse(stdout) as {
          hookSpecificOutput: { hookEventName: string; additionalContext: string };
        };
        expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart");
        return output.hookSpecificOutput.additionalContext;
      }),
    );
  return {
    fire,
    sessionStart,
    prompt: (promptId: string, prompt: string) =>
      fire("UserPromptSubmit", { prompt_id: promptId, prompt }),
    stop: (promptId: string, text: string, backgroundTasks: ReadonlyArray<unknown> = []) =>
      fire("Stop", {
        prompt_id: promptId,
        last_assistant_message: text,
        stop_hook_active: false,
        background_tasks: backgroundTasks,
      }),
    subagentStart: (agentId: string) =>
      fire("SubagentStart", { agent_id: agentId, agent_type: "general-purpose" }),
    subagentStop: (agentId: string) =>
      fire("SubagentStop", { agent_id: agentId, agent_type: "general-purpose" }),
  };
};
