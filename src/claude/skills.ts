/**
 * The skills Claude Code has in a workspace (#903). Only a session's `init` message says which
 * of its commands are skills, and Claude Code sends it with the first prompt. So regent sends a
 * built-in command that runs no turn, and describes each skill from the command list. The session
 * is not saved, and loads no hooks or MCP servers.
 */
import {
  type Options,
  query as sdkQuery,
  type SDKUserMessage,
  type SlashCommand,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { HarnessSkill, SkillReader } from "../harness/HarnessDefinition.ts";
import { readingSkills } from "../harness/skills.ts";
import { DriverError } from "../headless/Driver.ts";
import { launchWatched, type WatchedProcess } from "../headless/watchedProcess.ts";
import { findClaude, noClaude } from "./launch.ts";
import { sdkLaunchOptions } from "./launchArgs.ts";

/** Local to Claude Code: it reaches no model. */
const LOCAL_COMMAND = "reload-skills";

const failed = (detail: string) => new DriverError({ operation: "read", detail });

/** A plugin's skill can be listed as `plugin:name`, and its command as `name`. */
const commandOf = (
  skill: string,
  skills: ReadonlyArray<string>,
  commands: ReadonlyArray<SlashCommand>,
) =>
  commands.find(({ name, aliases }) => name === skill || aliases?.includes(skill) === true) ??
  commands.find(
    ({ name, builtin }) => builtin !== true && skill.endsWith(`:${name}`) && !skills.includes(name),
  );

export interface ClaudeSkillsOptions {
  /** The SDK's `query`. Tests pass a fake. */
  readonly query?: typeof sdkQuery;
  /** The `claude` executable. Defaults to `claude` on the launch's PATH. */
  readonly claudePath?: string;
}

export const claudeSkills =
  (options: ClaudeSkillsOptions = {}): SkillReader =>
  (spec) =>
    readingSkills(
      "Claude",
      Effect.gen(function* () {
        const claudePath = options.claudePath ?? findClaude(spec.env);
        if (claudePath === undefined) return yield* noClaude("list skills");
        let launched: WatchedProcess | undefined;
        yield* Effect.addFinalizer(() => Effect.suspend(() => launched?.terminate ?? Effect.void));
        const prompts = yield* Queue.unbounded<SDKUserMessage, Cause.Done>();
        const role = sdkLaunchOptions(spec.launchArgs);
        const sdkOptions: Options = {
          settingSources: ["user", "project", "local"],
          settings: { disableAllHooks: true },
          strictMcpConfig: true,
          persistSession: false,
          cwd: spec.cwd,
          env: { ...spec.env },
          pathToClaudeCodeExecutable: claudePath,
          plugins: role.plugins,
          additionalDirectories: role.additionalDirectories,
          extraArgs: { ...role.extraArgs },
          stderr: () => {},
          spawnClaudeCodeProcess: (spawn) => {
            launched = launchWatched({
              name: "regent-claude",
              command: spawn.command,
              args: spawn.args,
              cwd: spawn.cwd ?? spec.cwd,
              env: spawn.env,
              grace: Duration.seconds(1),
              signal: spawn.signal,
            });
            return launched.child as unknown as SpawnedProcess;
          },
        };
        const running = yield* Effect.acquireRelease(
          Effect.try({
            try: () =>
              (options.query ?? sdkQuery)({
                prompt: Stream.fromQueue(prompts).pipe(Stream.toAsyncIterable),
                options: sdkOptions,
              }),
            catch: (cause) => failed(String(cause)),
          }),
          (query) => Queue.end(prompts).pipe(Effect.andThen(Effect.sync(() => query.close()))),
        );
        const ask = <A>(read: () => Promise<A>) =>
          Effect.tryPromise({ try: read, catch: (cause) => failed(String(cause)) });
        const { commands } = yield* ask(() => running.initializationResult());
        // Anything else of that name would be a prompt, and start a turn.
        if (!commands.some(({ name, builtin }) => name === LOCAL_COMMAND && builtin === true)) {
          return yield* failed(`this Claude Code has no /${LOCAL_COMMAND}. Update Claude Code.`);
        }
        yield* Queue.offer(prompts, {
          type: "user",
          message: { role: "user", content: `/${LOCAL_COMMAND}` },
          parent_tool_use_id: null,
        });
        const names = yield* ask(async () => {
          for await (const message of running) {
            if (message.type === "system" && message.subtype === "init") return message.skills;
          }
          return undefined;
        });
        if (names === undefined) return yield* failed("Claude Code sent no skill list");
        return names.map((name): HarnessSkill => {
          const description = commandOf(name, names, commands)?.description;
          return { name, ...(description ? { description } : {}) };
        });
      }),
    );
