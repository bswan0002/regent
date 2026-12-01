/**
 * A Daemon with one Project (alpha) whose Threads default to pi, a fake pi Driver and a fake
 * Claude Driver whose Turn ledger comes from hooks, and the Requests module: for Delegate and
 * implicit-Reply tests driven over the socket as the CLI and Adapters drive them (#48).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config files and run the real hook script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import { makeAdapterModule } from "../src/adapters/AdapterModule.ts";
import { makeAttentionModule } from "../src/attention/AttentionModule.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { makeRequestsModule } from "../src/requests/RequestsModule.ts";
import { makeWorkspacesModule } from "../src/workspaces/WorkspacesModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { type FakeDriverOptions, type FakeProcess, makeFakeDriver } from "./fakeDriver.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

const PI_MODEL = "openai-codex/gpt-6.2-sol";
const HOOK_SCRIPT = NodePath.resolve(import.meta.dirname, "../plugins/regent/hooks/regent-hook.pl");
const TEST_PATH = process.env["PATH"] ?? "";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

let counter = 0;
const nextId = () => `delegate-cmd-${++counter}`;

export interface DelegateFixtureOptions {
  /** Extra lines for alpha's Project file. */
  readonly project?: string;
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

const initRepo = (dir: string) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  gitIn(dir, "init", "-q", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "hello\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-q", "-m", "init");
};

export const setupDelegate = (options: DelegateFixtureOptions = {}) =>
  Effect.gen(function* () {
    const root = options.dirs?.root ?? (yield* tempStateDir);
    const configDir = NodePath.join(root, "config");
    const alpha = NodePath.join(root, "alpha");
    const fresh = !NodeFS.existsSync(alpha);
    for (const dir of [
      alpha,
      NodePath.join(configDir, "projects"),
      NodePath.join(configDir, "roles"),
    ]) {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    const repos = typeof options.git === "object" ? options.git.repos : undefined;
    if (fresh && options.git !== undefined && options.git !== false) {
      if (repos === undefined) initRepo(alpha);
      else for (const repo of repos) initRepo(NodePath.join(alpha, repo));
    }
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "alpha.toml"),
      `root = "${alpha}"\n${repos === undefined ? "" : `repos = [${repos.map((repo) => `"${repo}"`).join(", ")}]\n`}${options.project ?? ""}\n[defaults]\nharness = "pi"\nmodel = "${PI_MODEL}"\n`,
    );
    if (options.config !== undefined) {
      NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), options.config);
    }
    for (const [name, body] of Object.entries(options.roles ?? {})) {
      NodeFS.writeFileSync(NodePath.join(configDir, "roles", `${name}.toml`), body);
    }
    const pi = makeFakeDriver(options.pi);
    const claude = makeFakeDriver({ turnLedger: "hooks" });
    const codex = makeFakeDriver();
    const notifier = makeFakeNotifier();
    const harnesses = makeHarnessRegistry({
      drivers: { pi: pi.driver, claude: claude.driver, codex: codex.driver },
    });
    const daemon = yield* bootDaemon({
      stateDir: options.dirs?.stateDir ?? (yield* tempStateDir),
      modules: [
        makeThreadsModule({ configDir, harnesses }),
        makeHeadlessModule({ configDir, harnesses, hiddenTui: unusedHiddenTui }),
        makeAttentionModule({ configDir, notify: notifier.notify }),
        makeAdapterModule,
        makeRequestsModule({ configDir, harnesses }),
        makeWorkspacesModule({ configDir, ...options.workspaces }),
      ],
    });
    const client = yield* connect(daemon.socketPath);
    const result = (reply: unknown) =>
      "error" in (reply as object) ? reply : (reply as { result: unknown }).result;
    const dispatch = (type: string, payload: unknown, threadId?: string) =>
      client
        .dispatch({
          commandId: nextId(),
          type,
          ...(threadId === undefined ? {} : { threadId }),
          payload,
        })
        .pipe(Effect.map(result));
    const query = (name: string, input: unknown) =>
      client.call({ type: "query", name, input }).pipe(Effect.map((value) => value as any));

    const regent = {
      create: (name: string, payload: Record<string, unknown> = {}) =>
        dispatch("thread.create", { project: "alpha", name, born: "headless", ...payload }).pipe(
          Effect.map((view) => view as { id: string; name: string }),
        ),
      /** A Message from Ben. */
      send: (threadId: string, body: string, deliveryMode?: "queue" | "steer" | "interrupt") =>
        dispatch(
          "message.send",
          { body, ...(deliveryMode === undefined ? {} : { deliveryMode }) },
          threadId,
        ),
      /** Ben's own Delegate, from the CLI. */
      delegate: (payload: Record<string, unknown>, parentId?: string) =>
        dispatch("thread.delegate", { project: "alpha", ...payload }, parentId).pipe(
          Effect.map((value) => value as any),
        ),
      archive: (threadId: string) => dispatch("thread.archive", {}, threadId),
      show: (ref: string) => query("thread.show", { project: "alpha", ref }),
      list: () => query("thread.list", { project: "alpha" }).pipe(Effect.map((r) => r.threads)),
      requests: (all = false) =>
        query("request.list", { all }).pipe(Effect.map((list) => list.requests as Array<any>)),
      request: (requestId: string) => query("request.get", { requestId }),
      /** As `regent answer` does: find the Question, then answer it on the Thread that asked. */
      answer: (questionId: string, answer: string) =>
        Effect.gen(function* () {
          const question = yield* query("request.get", { requestId: questionId });
          return (yield* dispatch(
            "question.answer",
            { questionId, answer },
            question.requesterId ?? undefined,
          )) as any;
        }),
      inbox: () =>
        query("ben.inbox", { all: true }).pipe(Effect.map((list) => list.messages as Array<any>)),
      /** Waits until the Thread's Workspace is no longer being created or removed. */
      settled: (threadId: string) =>
        client.subscribe("workspace.settled", { threadId }).pipe(
          Stream.runHead,
          Effect.map((first) => (first as any).value as any),
        ),
      /** Ben's `regent workspace rm`. */
      removeWorkspace: (threadId: string, force = false) =>
        dispatch("workspace.remove", { force }, threadId),
      attention: () =>
        query("attention.list", { all: true }).pipe(Effect.map((list) => list.items as Array<any>)),
    };

    /** The process of a Thread, once it has one. */
    const processOf = (driver: typeof pi, threadId: string) =>
      Effect.gen(function* () {
        yield* waitFor(() => driver.processes.some((p) => p.spec.threadId === threadId));
        return driver.processes.findLast((p) => p.spec.threadId === threadId)!;
      });

    /** Wakes a Thread with a Message from Ben, so it has a process and a Lease. */
    const wake = (driver: typeof pi, threadId: string, body = "Start.") =>
      Effect.gen(function* () {
        yield* regent.send(threadId, body);
        const process = yield* processOf(driver, threadId);
        yield* waitFor(() => process.prompts.length > 0);
        return process;
      });

    /** The Adapter of a running process, as the channel server or pi extension makes it. */
    const linkOf = (process: FakeProcess): Effect.Effect<AgentLink.AgentLink, never, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.sync(() =>
          AgentLink.make({
            socketPath: daemon.socketPath,
            threadId: process.spec.threadId,
            token: process.spec.env["REGENT_TOKEN"]!,
            harness: process.spec.env["REGENT_HARNESS"] ?? "pi",
            session: () => process.sessionRef,
          }),
        ),
        (link) => link.close,
      );

    return {
      pi,
      claude,
      codex,
      notifier,
      regent,
      dispatch,
      query,
      subscribe: client.subscribe,
      socketPath: daemon.socketPath,
      wake,
      processOf,
      linkOf,
      configDir,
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
  Effect.callback<string>((resume) => {
    const child = NodeChildProcess.spawn("perl", [HOOK_SCRIPT, event], {
      env: { PATH: TEST_PATH, ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.once("close", () => resume(Effect.succeed(stdout)));
    child.stdin.end(encodeJson(input));
  });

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
