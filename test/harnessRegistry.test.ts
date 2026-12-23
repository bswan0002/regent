/**
 * The harness registry (ADR-0010): every built-in definition is complete, and a harness that
 * only the registry knows can be created, listed, and run, driven over the daemon socket as the
 * CLI drives it, with a fake driver playing the third harness.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- A test writes a real project file, and one imports the CLI in a fresh Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BUILT_IN_HARNESS_NAMES, BUILT_IN_HARNESSES } from "../src/harness/builtIn.ts";
import type { HarnessDefinition } from "../src/harness/HarnessDefinition.ts";
import { makeRoleLaunch } from "../src/harness/roleLaunch.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { NAME_PATTERN } from "../src/threads/vocabulary.ts";
import { makeWorld } from "./world.ts";
import { rejected } from "./harness.ts";
import { createdThread, flatCreate } from "./createFixture.ts";

const decodes = (schema: Schema.Codec<unknown, unknown>, value: unknown) =>
  Schema.decodeUnknownExit(schema)(value)._tag === "Success";

describe("the built-in harness registry", () => {
  it("lists each harness once, Claude first as the default", () => {
    expect(BUILT_IN_HARNESS_NAMES).toEqual(["claude", "pi", "codex", "opencode"]);
    expect(makeHarnessRegistry().default.name).toBe("claude");
  });

  it.effect("has a complete definition for every harness", () =>
    Effect.gen(function* () {
      for (const harness of BUILT_IN_HARNESSES) {
        // Every fact is stated, as a value or as undefined for "none".
        expect(Object.keys(harness).sort()).toEqual(DEFINITION_KEYS);
        expect(harness.name).toMatch(NAME_PATTERN);
        expect(["driver", "hooks"]).toContain(harness.turnLedger);
        if (harness.attach !== undefined) {
          expect(["handoff", "shared"]).toContain(harness.attach.style);
          expect(["undefined", "function"]).toContain(typeof harness.attach.newSessionRef);
          expect(typeof harness.attach.command).toBe("function");
        }
        if (harness.transcript !== undefined) {
          expect(typeof harness.transcript.tip).toBe("function");
          expect(typeof harness.transcript.endedByHuman).toBe("function");
        }
        expect(typeof harness.history).toBe("function");
        expect(typeof harness.skills).toBe("function");
        expect(typeof harness.enforcesPermissionModes).toBe("boolean");
        expect(typeof harness.steersWhileAttached).toBe("boolean");
        expect(harness.subagentTool === undefined || harness.subagentTool !== "").toBe(true);
        expect(["hook", "adapter", "driver"]).toContain(harness.contextReinjection);
        expect(decodes(harness.roleLaunch, { args: ["--verbose"], env: { A: "b" } })).toBe(true);
        expect(decodes(harness.roleLaunch, { args: "--verbose" })).toBe(false);
        expect(typeof harness.doctor.checks).toBe("function");
        expect(harness.effort.levels === undefined || harness.effort.levels.length > 0).toBe(true);
        expect(Array.isArray(harness.effort.launchFlags)).toBe(true);

        // The driver only starts a process.
        const driver = yield* Effect.promise(() => harness.loadDriver());
        expect(Object.keys(driver)).toEqual(["start"]);
      }
    }),
  );

  // Bun has no `registerHooks` to list the loaded modules with (scripts/bun/test.sh).
  it.skipIf(process.versions["bun"] !== undefined)(
    "loads no harness SDK, driver or terminal renderer into the CLI",
    () => {
      // A fresh Node imports the CLI's entry module and lists every module it loaded.
      const loaded = JSON.parse(
        NodeChildProcess.execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { registerHooks } from "node:module";
           const loaded = [];
           registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
           await import(${JSON.stringify(CLI_MAIN)});
           process.stdout.write(JSON.stringify(loaded));`,
          ],
          { encoding: "utf8" },
        ),
      ) as ReadonlyArray<string>;
      expect(loaded).toContain(NodeURL.pathToFileURL(CLI_MAIN).href);
      expect(loaded.filter((url) => /\/node_modules\/(ink|react)\//.test(url))).toEqual([]);
      // The driver port (`src/headless/Driver.ts`) imports only Effect. The harnesses' drivers
      // import their SDKs and process clients: Claude's Agent SDK, pi's RPC, Codex's app-server.
      expect(
        loaded.filter((url) =>
          /claude-agent-sdk|\/src\/(claude|pi|codex|opencode)\/(\w*Driver|rpc|history)\.ts$|\/src\/codex\/appServer\//.test(
            url,
          ),
        ),
      ).toEqual([]);
    },
  );
});

/** Every member of a harness definition, sorted. */
const DEFINITION_KEYS = [
  "account",
  "attach",
  "contextReinjection",
  "doctor",
  "effort",
  "enforcesPermissionModes",
  "evidence",
  "history",
  "loadDriver",
  "name",
  "roleInstructions",
  "roleLaunch",
  "sendCheckpoint",
  "shellSession",
  "skills",
  "steersWhileAttached",
  "subagentTool",
  "transcript",
  "turnLedger",
];

const CLI_MAIN = NodePath.resolve(import.meta.dirname, "../src/cli/main.ts");

/** A third harness that no code outside the registry names. */
const FAKE_HARNESS: HarnessDefinition = {
  name: "fake",
  effort: { levels: undefined, launchFlags: [] },
  loadDriver: () => Promise.reject(new Error("tests pass the fake driver to the registry")),
  turnLedger: "driver",
  attach: undefined,
  transcript: undefined,
  history: undefined,
  evidence: undefined,
  sendCheckpoint: undefined,
  skills: undefined,
  enforcesPermissionModes: false,
  steersWhileAttached: false,
  subagentTool: undefined,
  contextReinjection: "driver",
  roleInstructions: "prompt",
  shellSession: undefined,
  roleLaunch: makeRoleLaunch({ harness: "fake", reserved: [] }),
  account: () => "fake",
  doctor: { checks: () => Effect.succeed([]) },
};

const setup = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: `[defaults]\nmodel = "m"\n` },
    definitions: (builtIn) => [...builtIn, FAKE_HARNESS],
    // A fake driver plays the third harness, and is the only driver the registry runs.
    drivers: ({ pi }) => ({ fake: pi.driver }),
  });
  const alpha = world.dir("alpha");
  const create = (payload: { readonly harness?: string; readonly name?: string }) =>
    world
      .dispatch("thread.create", flatCreate({ cwd: alpha, ...payload }))
      .pipe(Effect.map(createdThread));
  const list = world.query("thread.list", { all: true });
  return {
    fixture: { alpha, configDir: world.configDir },
    fake: world.pi,
    dispatch: world.dispatch,
    drain: world.drain,
    create,
    list,
  };
});

describe("a harness only the registry knows", () => {
  it.effect("can be created, listed, and run, with no other change", () =>
    Effect.gen(function* () {
      const { fake, dispatch, drain, create, list } = yield* setup;

      const thread = (yield* create({ harness: "fake" })) as { id: string; name: string };
      expect(thread).toMatchObject({ name: "general-1", harness: "fake" });
      expect(yield* list).toMatchObject({
        threads: [{ name: "general-1", harness: "fake" }],
      });

      const sent = yield* dispatch("message.send", { body: "Say hello." }, thread.id);
      expect(sent).toMatchObject({ outcome: "woke" });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      expect(fake.latest.prompts).toEqual(["Say hello."]);
    }).pipe(Effect.scoped),
  );
});

describe("an unknown harness", () => {
  it.effect("is refused on the socket, naming the harnesses regent knows", () =>
    Effect.gen(function* () {
      const { create } = yield* setup;
      expect(yield* rejected(create({ harness: "gemini" }))).toMatchObject({
        error: {
          message: 'Unknown harness "gemini". Regent knows: claude, pi, codex, opencode, fake.',
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("in a project file disables that project, naming the harnesses regent knows", () =>
    Effect.gen(function* () {
      const { fixture, list } = yield* setup;
      NodeFS.writeFileSync(
        NodePath.join(fixture.configDir, "projects", "beta.toml"),
        `root = "${NodePath.dirname(fixture.alpha)}"\n[defaults]\nharness = "gemini"\n`,
      );
      expect((yield* list).problems).toEqual([
        expect.stringContaining(
          'defaults.harness: Expected a harness Regent knows (claude, pi, codex, opencode), got "gemini"',
        ),
      ]);
    }).pipe(Effect.scoped),
  );
});
