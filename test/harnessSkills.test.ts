/**
 * Each harness's skill reader against a scripted harness (#903), and what the Daemon answers a
 * client with. The shapes are those of pi 1.10, Claude Code 2.1.346, Codex 0.177.3 and OpenCode
 * 2.5.1.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A Thread's workspace is its real path.
import * as NodeFS from "node:fs";
import type { query as sdkQuery, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { claudeSkills } from "../src/claude/skills.ts";
import { codexSkills } from "../src/codex/skills.ts";
import type { SkillReader, SkillSpec } from "../src/harness/HarnessDefinition.ts";
import { DriverError } from "../src/headless/Driver.ts";
import { openCodeSkills } from "../src/opencode/skills.ts";
import type { PiConnect } from "../src/pi/PiDriver.ts";
import type { PiRpcError, PiRpcRecord, PiRpcSpawnOptions } from "../src/pi/rpc.ts";
import { piSkills } from "../src/pi/skills.ts";
import { ThreadSkills } from "../src/threads/operations.ts";
import { makeCodexHome, makeScriptedAppServers } from "./scriptedCodex.ts";
import { makeScriptedOpenCodeServers } from "./scriptedOpenCode.ts";
import { makeWorld } from "./world.ts";

const spec = (launchArgs: ReadonlyArray<string> = []): SkillSpec => ({
  cwd: "/scripted/cwd",
  env: { PATH: "/bin" },
  launchArgs,
});

describe("Codex's skills", () => {
  const read = (data: unknown) => {
    const home = makeCodexHome();
    home.answers.set("skills/list", () => ({ result: data }));
    const servers = makeScriptedAppServers(home);
    return codexSkills({ command: "codex", appServer: servers.factory })(spec()).pipe(
      Effect.map((skills) => ({ skills, server: servers.started[0]! })),
    );
  };

  it.effect("are the enabled ones for the workspace, with files where a name repeats", () =>
    Effect.gen(function* () {
      const skill = (name: string, path: string, enabled = true) => ({
        name,
        description: `${name} at ${path}`,
        path,
        enabled,
      });
      const { skills, server } = yield* read({
        data: [
          {
            cwd: "/scripted/cwd",
            skills: [
              skill("tdd", "/repo/tdd"),
              skill("pdf:pdf", "/plugin/pdf"),
              skill("off", "/repo/off", false),
              skill("tdd", "/user/tdd"),
              skill("pdf:pdf", "/old/pdf", false),
            ],
          },
        ],
      });
      expect(server.requests("skills/list")).toEqual([{ cwds: ["/scripted/cwd"] }]);
      expect(server.requests("thread/start")).toEqual([]);
      expect(skills).toEqual([
        { name: "tdd", description: "tdd at /repo/tdd", path: "/repo/tdd" },
        { name: "pdf:pdf", description: "pdf:pdf at /plugin/pdf" },
        { name: "tdd", description: "tdd at /user/tdd", path: "/user/tdd" },
      ]);
    }),
  );

  it.effect("are unavailable, not none, when the answer has no list", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(read({}))).message).toContain("list Codex's skills");
    }),
  );
});

describe("OpenCode's skills", () => {
  it.effect("are read until its plugins have added theirs", () =>
    Effect.gen(function* () {
      const servers = makeScriptedOpenCodeServers();
      const own = { id: "report", name: "Report", description: "Report a bug" };
      const answers = [[], [own], [own, { id: "tdd", name: "TDD" }]];
      const asked: Array<string> = [];
      const reading = yield* openCodeSkills({
        command: "opencode",
        server: (options) =>
          servers.factory(options).pipe(
            Effect.map((server) => ({
              ...server,
              request: (method, path) => {
                asked.push(`${method} ${path}`);
                return Effect.succeed({ data: answers[asked.length - 1] ?? answers.at(-1) });
              },
            })),
          ),
      })(spec()).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(reading)).toEqual([
        { name: "report", description: "Report a bug" },
        { name: "tdd" },
      ]);
      expect(asked[0]).toBe("GET /api/skill?location%5Bdirectory%5D=%2Fscripted%2Fcwd");
    }),
  );
});

describe("pi's skills", () => {
  it.effect("are its skill commands, with the role's args and no session", () =>
    Effect.gen(function* () {
      const launched: Array<PiRpcSpawnOptions> = [];
      const sent: Array<PiRpcRecord> = [];
      const connect: PiConnect = (options) =>
        Effect.gen(function* () {
          launched.push(options);
          const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
          yield* Queue.offer(events, {
            type: "extension_ui_request",
            id: "ask-1",
            method: "confirm",
          });
          const dismissed = yield* Queue.unbounded<void>();
          return {
            pid: 1,
            events,
            send: (record) =>
              Effect.sync(() => sent.push(record)).pipe(
                Effect.andThen(Queue.offer(dismissed, undefined)),
                Effect.asVoid,
              ),
            // pi answers once its extensions have started, and one waits for an answer.
            request: (record) =>
              Queue.take(dismissed).pipe(
                Effect.as(
                  record["type"] === "get_commands"
                    ? {
                        commands: [
                          { name: "browser", source: "extension", description: "Not a skill" },
                          { name: "fix", source: "prompt" },
                          { name: "skill:tdd", source: "skill", description: "Test first" },
                        ],
                      }
                    : undefined,
                ),
              ),
            exited: Effect.never,
            terminate: Effect.void,
          };
        });
      expect(yield* piSkills({ connect })(spec(["--skill", "/extra"]))).toEqual([
        { name: "tdd", description: "Test first" },
      ]);
      expect(sent).toEqual([{ type: "extension_ui_response", id: "ask-1", cancelled: true }]);
      expect(launched[0]).toMatchObject({
        args: ["--mode", "rpc", "--no-session", "--skill", "/extra"],
        cwd: "/scripted/cwd",
      });
    }),
  );
});

describe("Claude's skills", () => {
  const COMMANDS = [
    { name: "reload-skills", description: "Local", argumentHint: "", builtin: true },
    { name: "clear", description: "Not a skill", argumentHint: "", builtin: true },
    { name: "tdd", description: "Test first", argumentHint: "" },
    { name: "docs", description: "Write docs", argumentHint: "" },
  ];
  /** Claude as far as the reader asks it: its commands, then `init` with the first prompt. */
  const fake = (commands: ReadonlyArray<unknown>) => {
    const seen = { prompts: [] as Array<unknown>, options: undefined as unknown, closed: 0 };
    const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options: unknown }) => {
      seen.options = params.options;
      const messages = (async function* () {
        for await (const { message } of params.prompt) {
          seen.prompts.push(message.content);
          yield { type: "system", subtype: "init", skills: ["tdd", "plugin:docs", "hidden"] };
        }
      })();
      return Object.assign(messages, {
        initializationResult: () => Promise.resolve({ commands }),
        close: () => {
          seen.closed++;
        },
      });
    }) as unknown as typeof sdkQuery;
    return { seen, read: claudeSkills({ query, claudePath: "/bin/claude" }) };
  };

  it.effect("are the ones its session names, described by its commands, without a turn", () =>
    Effect.gen(function* () {
      const { seen, read } = fake(COMMANDS);
      expect(yield* read(spec(["--plugin-dir", "/extra"]))).toEqual([
        { name: "tdd", description: "Test first" },
        { name: "plugin:docs", description: "Write docs" },
        { name: "hidden" },
      ]);
      const own = { name: "plugin:docs", description: "The plugin's", argumentHint: "" };
      const exact = yield* fake([...COMMANDS, own]).read(spec());
      expect(exact[1]).toEqual({ name: "plugin:docs", description: "The plugin's" });
      expect(seen.prompts).toEqual(["/reload-skills"]);
      expect(seen.closed).toBe(1);
      expect(seen.options).toMatchObject({
        cwd: "/scripted/cwd",
        persistSession: false,
        strictMcpConfig: true,
        settings: { disableAllHooks: true },
        plugins: [{ type: "local", path: "/extra" }],
      });
    }),
  );

  it.effect("are unavailable where that command would start a turn", () =>
    Effect.gen(function* () {
      const { seen, read } = fake([{ ...COMMANDS[0], builtin: undefined }]);
      expect((yield* Effect.flip(read(spec()))).message).toContain("list Claude's skills");
      expect(seen.prompts).toEqual([]);
      expect(seen.closed).toBe(1);
    }),
  );
});

describe("thread.skills", () => {
  it.effect("asks the Thread's harness in its workspace, once for Threads launched alike", () =>
    Effect.gen(function* () {
      const asked: Array<readonly [string, string, ReadonlyArray<string>]> = [];
      const reader =
        (harness: string): SkillReader =>
        ({ cwd, launchArgs }) => {
          asked.push([harness, cwd, launchArgs]);
          return harness === "codex"
            ? Effect.fail(new DriverError({ operation: "list Codex's skills", detail: "gone" }))
            : Effect.succeed([
                { name: `${harness}-only`, description: ` two\n lines ${"x".repeat(400)}` },
                { name: `${harness}-only` },
                { name: "bad\nname" },
              ]);
        };
      const world = yield* makeWorld({
        projects: {
          alpha: `[defaults]\nharness = "pi"\n`,
          beta: `[defaults]\nharness = "codex"\n`,
        },
        roles: { extra: `[launch]\nargs = ["--skill", "/extra"]\n` },
        definitions: (builtIn) =>
          builtIn.map((definition) => ({ ...definition, skills: reader(definition.name) })),
      });
      const create = (project: string, role?: string) =>
        world.verbs.human
          .create({ where: { project }, ...(role === undefined ? {} : { role }) })
          .pipe(Effect.map(({ thread }) => thread.id));
      const alpha = NodeFS.realpathSync(world.dir("alpha"));
      const one = yield* create("alpha");
      const two = yield* create("alpha");
      const other = yield* create("alpha", "extra");
      const codex = yield* create("beta");
      const skills = (threadId: string) => world.query(ThreadSkills, { threadId });
      const found = yield* skills(one);
      expect(found.map(({ name }) => name)).toEqual(["pi-only"]);
      expect(found[0]!.description).toMatch(/^two lines x+$/);
      expect(found[0]!.description).toHaveLength(300);
      expect(yield* skills(two)).toEqual(found);
      expect(asked).toEqual([["pi", alpha, []]]);
      yield* skills(other);
      expect(asked[1]).toEqual(["pi", alpha, ["--skill", "/extra"]]);
      // A failure is not an empty list, and the next time asks again.
      expect((yield* Effect.flip(skills(codex))).message).toContain("list Codex's skills");
      yield* Effect.flip(skills(codex));
      expect(asked.slice(2).map(([harness]) => harness)).toEqual(["codex", "codex"]);
      expect((yield* Effect.flip(skills("nobody"))).message).toContain("No Thread has id");
    }).pipe(Effect.scoped),
  );
});
