/**
 * The Harness registry (ADR-0010): every built-in definition is complete, and a Harness that
 * only the registry knows can be created, listed, and run, driven over the Daemon socket as the
 * CLI drives it, with a fake Driver playing the third Harness.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- A test writes a real Project file, and one imports the CLI in a fresh Node.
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
import { Born, NAME_PATTERN } from "../src/threads/vocabulary.ts";
import { waitFor } from "./probe.ts";
import { makeWorld } from "./world.ts";
import { rejected } from "./harness.ts";

const decodes = (schema: Schema.Codec<unknown, unknown>, value: unknown) =>
  Schema.decodeUnknownExit(schema)(value)._tag === "Success";

describe("the built-in Harness registry", () => {
  it("lists each Harness once, Claude first as the default", () => {
    expect(BUILT_IN_HARNESS_NAMES).toEqual(["claude", "pi", "codex"]);
    expect(makeHarnessRegistry().default.name).toBe("claude");
  });

  it.effect("has a complete definition for every Harness", () =>
    Effect.gen(function* () {
      for (const harness of BUILT_IN_HARNESSES) {
        // Every fact is stated, as a value or as undefined for "none".
        expect(Object.keys(harness).sort()).toEqual(DEFINITION_KEYS);
        expect(harness.name).toMatch(NAME_PATTERN);
        expect(["driver", "hooks"]).toContain(harness.turnLedger);
        expect(harness.born.supported.length).toBeGreaterThan(0);
        for (const born of harness.born.supported) expect(Born.literals).toContain(born);
        expect(harness.born.supported).toContain(harness.born.default);
        // A Harness born in a hidden TUI says how, and only such a Harness does.
        expect(harness.birthCommand !== undefined).toBe(harness.born.supported.includes("tui"));
        if (harness.attach !== undefined) {
          expect(["handoff", "shared"]).toContain(harness.attach.style);
          expect(["undefined", "function"]).toContain(typeof harness.attach.newSessionRef);
          expect(typeof harness.attach.command).toBe("function");
        }
        if (harness.transcript !== undefined) {
          expect(typeof harness.transcript.tip).toBe("function");
          expect(typeof harness.transcript.endedByBen).toBe("function");
        }
        expect(typeof harness.enforcesPermissionModes).toBe("boolean");
        expect(typeof harness.steersWhileAttached).toBe("boolean");
        expect(harness.subagentTool === undefined || harness.subagentTool !== "").toBe(true);
        expect(["hook", "adapter", "driver"]).toContain(harness.contextReinjection);
        expect(decodes(harness.roleLaunch, { args: ["--verbose"], env: { A: "b" } })).toBe(true);
        expect(decodes(harness.roleLaunch, { args: "--verbose" })).toBe(false);
        expect(typeof harness.doctor.checks).toBe("function");

        // The Driver only starts a process.
        const driver = yield* Effect.promise(() => harness.loadDriver());
        expect(Object.keys(driver)).toEqual(["start"]);
      }
    }),
  );

  it("loads no Harness SDK or Driver into the CLI", () => {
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
    // The Driver port (`src/headless/Driver.ts`) imports only Effect. The Harnesses' Drivers
    // import their SDKs and process clients: Claude's Agent SDK, pi's RPC, Codex's app-server.
    expect(
      loaded.filter((url) =>
        /claude-agent-sdk|\/src\/(claude|pi|codex)\/(\w*Driver|rpc)\.ts$|\/src\/codex\/appServer\//.test(
          url,
        ),
      ),
    ).toEqual([]);
  });
});

/** Every member of a Harness definition, sorted. */
const DEFINITION_KEYS = [
  "attach",
  "birthCommand",
  "born",
  "contextReinjection",
  "doctor",
  "enforcesPermissionModes",
  "loadDriver",
  "name",
  "roleLaunch",
  "steersWhileAttached",
  "subagentTool",
  "transcript",
  "turnLedger",
];

const CLI_MAIN = NodePath.resolve(import.meta.dirname, "../src/cli/main.ts");

/** A third Harness that no code outside the registry names. */
const FAKE_HARNESS: HarnessDefinition = {
  name: "fake",
  loadDriver: () => Promise.reject(new Error("tests pass the fake Driver to the registry")),
  turnLedger: "driver",
  born: { supported: ["headless"], default: "headless" },
  birthCommand: undefined,
  attach: undefined,
  transcript: undefined,
  enforcesPermissionModes: false,
  steersWhileAttached: false,
  subagentTool: undefined,
  contextReinjection: "driver",
  roleLaunch: makeRoleLaunch({ harness: "fake", reserved: [] }),
  doctor: { checks: () => Effect.succeed([]) },
};

const setup = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: `[defaults]\nmodel = "m"\n` },
    definitions: (builtIn) => [...builtIn, FAKE_HARNESS],
    // A fake Driver plays the third Harness, and is the only Driver the registry runs.
    drivers: ({ pi }) => ({ fake: pi.driver }),
  });
  const alpha = world.dir("alpha");
  const create = (payload: Record<string, unknown>) =>
    world.dispatch("thread.create", { cwd: alpha, ...payload });
  const list = world.query("thread.list", { all: true });
  return {
    fixture: { alpha, configDir: world.configDir },
    fake: world.pi,
    dispatch: world.dispatch,
    create,
    list,
  };
});

describe("a Harness only the registry knows", () => {
  it.effect("can be created, listed, and run, with no other change", () =>
    Effect.gen(function* () {
      const { fake, dispatch, create, list } = yield* setup;

      const thread = (yield* create({ harness: "fake" })) as { id: string; name: string };
      expect(thread).toMatchObject({ name: "fake-1", harness: "fake" });
      expect(yield* list).toMatchObject({
        threads: [{ name: "fake-1", harness: "fake" }],
      });

      const sent = yield* dispatch("message.send", { body: "Say hello." }, thread.id);
      expect(sent).toMatchObject({ outcome: "woke" });
      yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts).toEqual(["Say hello."]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps to the born modes its definition supports", () =>
    Effect.gen(function* () {
      const { create } = yield* setup;
      expect(yield* rejected(create({ harness: "fake", born: "tui" }))).toMatchObject({
        error: { message: "fake Threads are always born Headless. Leave out --born tui." },
      });
    }).pipe(Effect.scoped),
  );
});

describe("an unknown Harness", () => {
  it.effect("is refused on the socket, naming the Harnesses regent knows", () =>
    Effect.gen(function* () {
      const { create } = yield* setup;
      expect(yield* rejected(create({ harness: "gemini" }))).toMatchObject({
        error: { message: 'Unknown Harness "gemini". regent knows: claude, pi, codex, fake.' },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("in a Project file disables that Project, naming the Harnesses regent knows", () =>
    Effect.gen(function* () {
      const { fixture, list } = yield* setup;
      NodeFS.writeFileSync(
        NodePath.join(fixture.configDir, "projects", "beta.toml"),
        `root = "${NodePath.dirname(fixture.alpha)}"\n[defaults]\nharness = "gemini"\n`,
      );
      expect((yield* list).problems).toEqual([
        expect.stringContaining(
          'defaults.harness: Expected a Harness regent knows (claude, pi, codex), got "gemini"',
        ),
      ]);
    }).pipe(Effect.scoped),
  );
});
