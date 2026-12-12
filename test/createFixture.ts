/**
 * Create scenario: one project (alpha) whose Threads default to pi, for create and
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
import type { CreateResult } from "../src/threads/operations.ts";
import type { Created } from "../src/client/Verbs.ts";
import type { PermissionMode } from "../src/threads/vocabulary.ts";
import type { FinishedCreate } from "../src/workspaces/awaitWorkspace.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { tempStateDir } from "./harness.ts";
import { runHookScript } from "./hookScript.ts";
import { makeWorld, type WorldOptions } from "./world.ts";

const PI_MODEL = "openai-codex/gpt-6.2-sol";
const TEST_PATH = process.env["PATH"] ?? "";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** World options pass through as they are, with `projects` written beside alpha's. */
export interface CreateFixtureOptions extends WorldOptions {
  /** Extra lines for alpha's project file. */
  readonly project?: string;
  /**
   * Make alpha a git repo with one commit, or with `repos`, a multi-repo project: each named
   * directory under alpha is its own repo with one commit.
   */
  readonly git?: boolean | { readonly repos: ReadonlyArray<string> };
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

type AnyCreate = CreateResult | FinishedCreate | Created;

/** Field `key` of a tool reply's `key: value` lines. */
export const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

/** A create's result, the daemon's or the verb's, known to have one target. */
export const single = <R extends AnyCreate>(result: R): Exclude<R, { children: unknown }> => {
  if ("children" in result)
    throw new Error(`Expected a single child, got batch ${result.batchId}.`);
  return result as Exclude<R, { children: unknown }>;
};

/** A create's result, the daemon's or the verb's, known to be a batch. */
const batch = <R extends AnyCreate>(result: R): Extract<R, { children: unknown }> => {
  if (!("children" in result)) throw new Error("Expected a batch, got a single child.");
  return result as Extract<R, { children: unknown }>;
};

/** The create verb's batch, known to have started every target. */
export const startedBatch = (result: FinishedCreate | Created) => {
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

export const setupCreate = ({ project, git, ...options }: CreateFixtureOptions = {}) =>
  Effect.gen(function* () {
    const root = options.root ?? (yield* tempStateDir);
    const alpha = NodePath.join(root, "alpha");
    const fresh = !NodeFS.existsSync(alpha);
    const repos = typeof git === "object" ? git.repos : undefined;
    if (fresh && git !== undefined && git !== false) {
      if (repos === undefined) initRepo(alpha);
      else for (const repo of repos) initRepo(NodePath.join(alpha, repo));
    }
    const world = yield* makeWorld({
      ...options,
      root,
      projects: {
        ...options.projects,
        alpha: `${repos === undefined ? "" : `repos = [${repos.map((repo) => `"${repo}"`).join(", ")}]\n`}${project ?? ""}\n[defaults]\nharness = "pi"\nmodel = "${PI_MODEL}"\n`,
      },
    });
    const { dispatch, query } = world;

    /**
     * Queries of the alpha scenario, and the daemon commands no verb runs. The world's own, such
     * as `archive`, are on `world.regent`; verbs run through `world.verbs` (#249).
     */
    const regent = {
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
    };

    return {
      world,
      regent,
      alpha,
    };
  });

export type CreateFixture = Effect.Success<ReturnType<typeof setupCreate>>;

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

/** A Claude session's hooks, headless or in a TUI, with the env it was launched with: one turn is `prompt`, `stop`, then the SDK `result`. */
export const hooksOf = (process: {
  readonly sessionRef: string;
  readonly spec: { readonly env: FakeProcess["spec"]["env"] };
}) => {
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

/** The one Thread a single-target `thread.create` made, as a raw dispatch returns it. */
export const createdThread = (result: CreateResult) => single(result).thread;

/** Role fields as tests give them flat, which `thread.create` takes under `overrides`. */
interface FlatOverrides {
  readonly harness?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly permissionMode?: PermissionMode;
  readonly layout?: string;
}

/** A `thread.create` payload from flat role fields: those set go under `overrides`. */
export const flatCreate = <P extends object>(payload: P & FlatOverrides) => {
  const { harness, model, effort, permissionMode, layout, ...rest } = payload;
  const overrides = Object.fromEntries(
    Object.entries({ harness, model, effort, permissionMode, layout }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  return Object.keys(overrides).length === 0 ? rest : { ...rest, overrides };
};
