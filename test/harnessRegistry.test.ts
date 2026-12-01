/**
 * The Harness registry (ADR-0010): every built-in definition is complete, and a Harness that
 * only the registry knows can be created, listed, and run, driven over the Daemon socket as the
 * CLI drives it, with a fake Driver playing the third Harness.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config and Project files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { BUILT_IN_HARNESS_NAMES, BUILT_IN_HARNESSES } from "../src/harness/builtIn.ts";
import type { HarnessDefinition } from "../src/harness/HarnessDefinition.ts";
import { makeRoleLaunch } from "../src/harness/roleLaunch.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { Born, NAME_PATTERN } from "../src/threads/vocabulary.ts";
import { makeFakeDriver } from "./fakeDriver.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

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
        expect(harness.name).toMatch(NAME_PATTERN);
        expect(harness.born.supported.length).toBeGreaterThan(0);
        for (const born of harness.born.supported) expect(Born.literals).toContain(born);
        expect(harness.born.supported).toContain(harness.born.default);
        expect(typeof harness.enforcesPermissionModes).toBe("boolean");
        expect(typeof harness.steersWhileAttached).toBe("boolean");
        expect(harness.subagentTool === undefined || harness.subagentTool !== "").toBe(true);
        expect(["hook", "adapter", "driver"]).toContain(harness.contextReinjection);
        expect(decodes(harness.roleLaunch, { args: ["--verbose"], env: { A: "b" } })).toBe(true);
        expect(decodes(harness.roleLaunch, { args: "--verbose" })).toBe(false);
        expect(typeof harness.doctor.checks).toBe("function");

        const driver = yield* Effect.promise(() => harness.loadDriver());
        expect(typeof driver.start).toBe("function");
        // A Harness born in a TUI needs the Driver to say how.
        expect(driver.birthCommand !== undefined || !harness.born.supported.includes("tui")).toBe(
          true,
        );
      }
    }),
  );
});

/** A third Harness that no code outside the registry names. */
const FAKE_HARNESS: HarnessDefinition = {
  name: "fake",
  loadDriver: () => Promise.reject(new Error("tests pass the fake Driver to the registry")),
  born: { supported: ["headless"], default: "headless" },
  enforcesPermissionModes: false,
  steersWhileAttached: false,
  subagentTool: undefined,
  contextReinjection: "driver",
  roleLaunch: makeRoleLaunch({ harness: "fake", reserved: [] }),
  doctor: { checks: () => Effect.succeed([]) },
};

const makeFixture: Effect.Effect<{ configDir: string; alpha: string }, never, Scope.Scope> =
  Effect.gen(function* () {
    const root = yield* tempStateDir;
    const configDir = NodePath.join(root, "config");
    const alpha = NodePath.join(root, "alpha");
    NodeFS.mkdirSync(alpha, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "alpha.toml"),
      `root = "${alpha}"\n[defaults]\nmodel = "m"\n`,
    );
    return { configDir, alpha };
  });

let counter = 0;

const setup = Effect.gen(function* () {
  const fixture = yield* makeFixture;
  const fake = makeFakeDriver();
  const harnesses = makeHarnessRegistry({
    definitions: [...BUILT_IN_HARNESSES, FAKE_HARNESS],
    drivers: { fake: fake.driver },
  });
  const daemon = yield* bootDaemon({
    stateDir: yield* tempStateDir,
    modules: [
      makeThreadsModule({ configDir: fixture.configDir, harnesses }),
      makeHeadlessModule({ configDir: fixture.configDir, harnesses, hiddenTui: unusedHiddenTui }),
    ],
  });
  const client = yield* connect(daemon.socketPath);
  const dispatch = (type: string, payload: unknown, threadId?: string) =>
    client
      .dispatch({
        commandId: `cmd-${++counter}`,
        type,
        ...(threadId === undefined ? {} : { threadId }),
        payload,
      })
      .pipe(Effect.map((reply) => ("error" in (reply as object) ? reply : (reply as any).result)));
  const create = (payload: Record<string, unknown>) =>
    dispatch("thread.create", { cwd: fixture.alpha, ...payload });
  const list = client.call({ type: "query", name: "thread.list", input: { all: true } });
  return { fixture, fake, dispatch, create, list };
});

describe("a Harness only the registry knows", () => {
  it.effect("can be created, listed, and run, with no other change", () =>
    Effect.gen(function* () {
      const { fake, dispatch, create, list } = yield* setup;

      const thread = (yield* create({ harness: "fake" })) as { id: string; name: string };
      expect(thread).toMatchObject({ name: "fake-1", harness: "fake" });
      expect((yield* list) as any).toMatchObject({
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
      expect(yield* create({ harness: "fake", born: "tui" })).toMatchObject({
        error: { message: "fake Threads are always born Headless. Leave out --born tui." },
      });
    }).pipe(Effect.scoped),
  );
});

describe("an unknown Harness", () => {
  it.effect("is refused on the socket, naming the Harnesses regent knows", () =>
    Effect.gen(function* () {
      const { create } = yield* setup;
      expect(yield* create({ harness: "gemini" })).toMatchObject({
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
      expect(((yield* list) as any).problems).toEqual([
        expect.stringContaining(
          'defaults.harness: Expected a Harness regent knows (claude, pi, codex), got "gemini"',
        ),
      ]);
    }).pipe(Effect.scoped),
  );
});
