/**
 * Delegate scenario: one Project (alpha) whose Threads default to pi, for Delegate and
 * implicit-Reply tests driven over the socket as the CLI and Adapters drive them (#48), with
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
import type { PayloadOf } from "../src/engine/Operation.ts";
import type { BatchView, RequestView } from "../src/requests/operations.ts";
import type {
  BatchDelegateResult,
  DelegateResult,
  SingleDelegateResult,
  ThreadCreate,
  ThreadDelegate,
} from "../src/threads/operations.ts";
import type { HookRunner } from "../src/hooks/HookRunner.ts";
import type { FakeDriverOptions, FakeProcess } from "./fakeDriver.ts";
import { tempStateDir } from "./harness.ts";
import { runHookScript } from "./hookScript.ts";
import { makeWorld } from "./world.ts";

const PI_MODEL = "openai-codex/gpt-6.2-sol";
const TEST_PATH = process.env["PATH"] ?? "";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface DelegateFixtureOptions {
  /** Extra lines for alpha's Project file. */
  readonly project?: string;
  /** Other Projects' files, by name, each under its own directory beside alpha. */
  readonly projects?: Readonly<Record<string, string>>;
  /** Role files, by name. */
  readonly roles?: Readonly<Record<string, string>>;
  /** Extra lines for `config.toml`. */
  readonly config?: string;
  /** Options for the fake pi Driver. */
  readonly pi?: FakeDriverOptions;
  /**
   * Make alpha a git repo with one commit, or with `repos`, a multi-repo Project: each named
   * directory under alpha is its own repo with one commit.
   */
  readonly git?: boolean | { readonly repos: ReadonlyArray<string> };
  /** The Workspaces module's command timeout and extra command environment. */
  readonly workspaces?: {
    readonly timeoutMs?: number;
    readonly commandEnv?: Record<string, string>;
  };
  /** Runs Hooks for real (`world.ts`). */
  readonly hookRunner?: HookRunner;
  /** Reuse these directories, to boot a second Daemon on the first one's database. */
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

/** A Delegate's result, known to have one target. */
export const single = (result: DelegateResult): SingleDelegateResult => {
  if ("children" in result)
    throw new Error(`Expected a single Child, got Batch ${result.batchId}.`);
  return result;
};

/** A Delegate's result, known to be a Batch. */
const batch = (result: DelegateResult): BatchDelegateResult => {
  if (!("children" in result)) throw new Error("Expected a Batch, got a single Child.");
  return result;
};

/** A lookup's result, known to be one Request. */
const oneRequest = (view: RequestView | BatchView): RequestView => {
  if ("requests" in view) throw new Error(`Expected a Request, got Batch ${view.batchId}.`);
  return view;
};

/** A lookup's result, known to be a Batch. */
const oneBatch = (view: RequestView | BatchView): BatchView => {
  if (!("requests" in view)) throw new Error(`Expected a Batch, got Request ${view.id}.`);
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

    const regent = {
      create: (name: string, payload: PayloadOf<typeof ThreadCreate> = {}) =>
        dispatch("thread.create", { project: "alpha", name, ...payload }),
      /** A Message from Ben. */
      send: world.regent.send,
      /** Ben's own Delegate of one target, from the CLI. */
      delegate: (payload: Omit<PayloadOf<typeof ThreadDelegate>, "project">, parentId?: string) =>
        dispatch("thread.delegate", { project: "alpha", ...payload }, parentId).pipe(
          Effect.map(single),
        ),
      /** Ben's own Delegate of several targets, from the CLI. */
      delegateBatch: (
        payload: Omit<PayloadOf<typeof ThreadDelegate>, "project">,
        parentId?: string,
      ) =>
        dispatch("thread.delegate", { project: "alpha", ...payload }, parentId).pipe(
          Effect.map(batch),
        ),
      archive: world.regent.archive,
      show: (ref: string) => query("thread.show", { project: "alpha", ref }),
      list: () => query("thread.list", { project: "alpha" }).pipe(Effect.map((r) => r.threads)),
      requests: (all = false) =>
        query("request.list", { all }).pipe(Effect.map((list) => list.requests)),
      /** One Request, as `regent requests` shows it. */
      request: (requestId: string) =>
        query("request.get", { requestId }).pipe(Effect.map(oneRequest)),
      /** One Batch, as `regent requests <batch>` shows it. */
      batch: (batchId: string) =>
        query("request.get", { requestId: batchId }).pipe(Effect.map(oneBatch)),
      /** As `regent answer` does: find the Question, then answer it on the Thread that asked. */
      answer: (questionId: string, answer: string) =>
        Effect.gen(function* () {
          const question = yield* query("request.get", { requestId: questionId });
          return yield* dispatch(
            "question.answer",
            { questionId, answer },
            question.requesterId ?? undefined,
          );
        }),
      inbox: () => query("ben.inbox", { all: true }).pipe(Effect.map((list) => list.messages)),
      /** Waits until the Thread's Workspace is no longer being created or removed. */
      settled: (threadId: string) =>
        world.subscribe("workspace.settled", { threadId }).pipe(
          Stream.runHead,
          Effect.map((first) => Option.getOrThrow(first)),
        ),
      /** Ben's `regent workspace rm`. */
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
      dispatch,
      query,
      subscribe: world.subscribe,
      socketPath: world.socketPath,
      wake: world.wake,
      processOf: world.processOf,
      linkOf: world.linkOf,
      configDir: world.configDir,
      stateDir: world.stateDir,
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

/** A Headless Claude process's hooks: one turn is `prompt`, `stop`, then the SDK `result`. */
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
