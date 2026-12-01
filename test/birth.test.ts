/**
 * Claude Threads born in a hidden TUI (ticket #11), driven over the Daemon socket as the CLI
 * drives them. A fake hidden-TUI port stands in for Rex and the TUI: the test fires the Adapter
 * plugin's real hook script with the env the Daemon gave the launch, sets what the screen shows,
 * and exits the TUI. A fake Claude Driver stands in for the Agent SDK after birth.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config files and run the real hook script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import { makeAttentionModule } from "../src/attention/AttentionModule.ts";
import { ADAPTER_PLUGIN_DIR } from "../src/claude/ClaudeDriver.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { REGENT_ROOT } from "../src/paths.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { FAKE_CLAUDE, makeFakeDriver } from "./fakeDriver.ts";
import { type FakeHiddenTuiOptions, type FakeTui, makeFakeHiddenTui } from "./fakeHiddenTui.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { eventually, waitFor } from "./probe.ts";

const MODEL = "claude-opus-5-5";
const HOOK_SCRIPT = NodePath.resolve(import.meta.dirname, "../plugins/regent/hooks/regent-hook.pl");
const TEST_PATH = process.env["PATH"] ?? "";
const TRUST_SCREEN = [
  "Quick safety check: Is this a project you created or one you trust?",
  "❯ 1. Yes, I trust this folder",
  "  2. No, exit",
].join("\n");

let counter = 0;
const nextId = () => `birth-cmd-${++counter}`;

const setup = (
  tuiOptions: FakeHiddenTuiOptions = {},
  stateDir?: string,
  /** Appended to the Project file. */
  projectToml = "",
) =>
  Effect.gen(function* () {
    const root = yield* tempStateDir;
    const configDir = NodePath.join(root, "config");
    const alpha = NodePath.join(root, "alpha");
    NodeFS.mkdirSync(alpha, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "alpha.toml"),
      `root = "${alpha}"\n[defaults]\nharness = "claude"\nmodel = "${MODEL}"\n${projectToml}`,
    );
    const fake = makeFakeDriver({ turnLedger: "hooks" });
    const tui = makeFakeHiddenTui(tuiOptions);
    const notifier = makeFakeNotifier();
    const daemon = yield* bootDaemon({
      stateDir: stateDir ?? (yield* tempStateDir),
      modules: [
        makeThreadsModule({ configDir }),
        makeHeadlessModule({
          configDir,
          harnesses: makeHarnessRegistry({ drivers: { claude: fake.driver } }),
          hiddenTui: tui.hiddenTui,
        }),
        makeAttentionModule({ configDir, notify: notifier.notify }),
      ],
    });
    const client = yield* connect(daemon.socketPath);
    const dispatch = (type: string, payload: unknown, threadId?: string) =>
      client
        .dispatch({
          commandId: nextId(),
          type,
          ...(threadId === undefined ? {} : { threadId }),
          payload,
        })
        .pipe(
          Effect.map((reply) => ("error" in (reply as object) ? reply : (reply as any).result)),
        );
    const query = (name: string, input: unknown) =>
      client.call({ type: "query", name, input }).pipe(Effect.map((value) => value as any));
    const regent = {
      create: (payload: Record<string, unknown> = {}) =>
        dispatch("thread.create", { cwd: alpha, ...payload }).pipe(
          Effect.map((view) => view as { id: string; name: string }),
        ),
      send: (threadId: string, body: string) => dispatch("message.send", { body }, threadId),
      archive: (threadId: string) => dispatch("thread.archive", {}, threadId),
      show: (threadId: string) => query("thread.show", { ref: threadId }),
      attention: query("attention.list", {}).pipe(Effect.map((list) => list.items as Array<any>)),
    };
    return { alpha, fake, tui, notifier, regent, socketPath: daemon.socketPath };
  });

type Fixture = Effect.Success<ReturnType<typeof setup>>;

/** Runs the plugin's hook script as Claude Code would, with the TUI's env. */
const runHook = (
  event: string,
  input: Record<string, unknown>,
  env: Readonly<Record<string, string>>,
): Effect.Effect<number> =>
  Effect.callback<number>((resume) => {
    const child = NodeChildProcess.spawn("perl", [HOOK_SCRIPT, event], {
      env: { ...env, PATH: TEST_PATH },
      stdio: ["pipe", "ignore", "inherit"],
    });
    child.once("exit", (code) => resume(Effect.succeed(code ?? -1)));
    child.stdin.end(JSON.stringify(input));
  });

/** The session id the TUI was told to create. */
const sessionOf = (tui: FakeTui) => tui.spec.argv[tui.spec.argv.indexOf("--session-id") + 1]!;

/** Plays the hidden TUI's hooks for its session. */
const hooksOf = (tui: FakeTui) => {
  const fire = (event: string, input: Record<string, unknown> = {}) =>
    runHook(event, { session_id: sessionOf(tui), hook_event_name: event, ...input }, tui.spec.env);
  return {
    fire,
    sessionStart: fire("SessionStart", { source: "startup" }),
    /** The first turn, from its prompt to its Stop. */
    firstTurn: (prompt: string, reply: string) =>
      Effect.gen(function* () {
        yield* fire("UserPromptSubmit", { prompt_id: "p1", prompt });
        yield* fire("Stop", {
          prompt_id: "p1",
          last_assistant_message: reply,
          stop_hook_active: false,
          background_tasks: [],
        });
      }),
  };
};

/** A Thread whose first Message has opened its hidden TUI, past the gate. */
const birthing = (fixture: Fixture, body = "Say hello.", create: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const thread = yield* fixture.regent.create(create);
    const sent = yield* fixture.regent.send(thread.id, body);
    yield* waitFor(() => fixture.tui.launches.length === 1 && fixture.tui.latest.begun);
    const tui = fixture.tui.latest;
    return { thread, sent, tui, hooks: hooksOf(tui) };
  });

describe("a Claude Thread born in a hidden TUI", () => {
  it.effect("runs its first Message as the TUI's first turn, holding the birth Lease", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, sent, tui, hooks } = yield* birthing(fixture);
      const session = sessionOf(tui);

      expect(sent).toMatchObject({ outcome: "woke" });
      expect(tui.spec).toMatchObject({
        label: `regent-birth-${thread.id}`,
        cwd: NodeFS.realpathSync(fixture.alpha),
        argv: [
          FAKE_CLAUDE,
          "--session-id",
          session,
          "--model",
          MODEL,
          "--permission-mode",
          "auto",
          "--plugin-dir",
          ADAPTER_PLUGIN_DIR,
          "--",
          "Say hello.",
        ],
        transcriptPath: `/fake/transcripts/${session}.jsonl`,
      });
      expect(tui.spec.env).toMatchObject({
        REGENT_THREAD: thread.id,
        REGENT_SOCKET: fixture.socketPath,
        REGENT_ROOT,
        REGENT_NODE: process.execPath,
      });
      expect(tui.spec.env["REGENT_TOKEN"]).toMatch(/^[0-9a-f]{64}$/);
      expect(tui.spec.env).not.toHaveProperty("REGENT_HEADLESS");
      // The Lease is recorded before the gate opens, so the TUI's first hook finds it.
      expect(yield* fixture.regent.show(thread.id)).toMatchObject({
        session: { current: session },
        lease: { holder: "birth", pid: tui.pid },
      });

      yield* hooks.sessionStart;
      yield* hooks.firstTurn("Say hello.", "Hello, Ben.");
      yield* waitFor(() => tui.exited);
      expect(tui.submitted).toEqual(["/exit"]);
      expect(tui.killed).toBe(false);

      const born = yield* eventually(fixture.regent.show(thread.id), (d) => d.lease === null);
      expect(born).toMatchObject({ turnState: "idle", session: { current: session } });
      expect(born.recentTurns).toMatchObject([
        { origin: "regent", status: "completed", finalText: "Hello, Ben." },
      ]);
      expect(born.recentMessages).toMatchObject([{ status: "delivered" }]);
      expect(fixture.fake.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("launches the hidden TUI with the Role's [launch] args and env", () =>
    Effect.gen(function* () {
      const fixture = yield* setup(
        {},
        undefined,
        `[roles.launcher.launch]\nargs = ["--effort", "high"]\nenv = { ROLE_VAR = "yes" }\n`,
      );
      const { thread, tui } = yield* birthing(fixture, "Say hello.", { role: "launcher" });
      const argv = tui.spec.argv;
      // Before `--`, so the first Message stays the prompt.
      expect(argv.slice(argv.indexOf("--plugin-dir") + 2)).toEqual([
        "--effort",
        "high",
        "--",
        "Say hello.",
      ]);
      expect(tui.spec.env).toMatchObject({ ROLE_VAR: "yes", REGENT_THREAD: thread.id });
    }).pipe(Effect.scoped),
  );

  it.effect("continues Headless on the born session, resumed", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* hooks.firstTurn("Say hello.", "Hello.");
      yield* eventually(fixture.regent.show(thread.id), (d) => d.lease === null);

      yield* fixture.regent.send(thread.id, "And again.");
      yield* waitFor(() => fixture.fake.prompts.length === 1);
      expect(fixture.fake.latest.spec).toMatchObject({ sessionRef: sessionOf(tui), model: MODEL });
      expect(fixture.fake.prompts).toEqual(["And again."]);
      expect(fixture.tui.launches).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers Messages sent during the birth Headless, after the TUI exits", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ holdTurnSettled: true });
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* fixture.regent.send(thread.id, "One more thing.");
      yield* hooks.firstTurn("Say hello.", "Hello.");
      // The TUI is still waiting for its transcript's turn_duration row.
      expect(tui.submitted).toEqual([]);
      expect(fixture.fake.processes).toHaveLength(0);

      yield* tui.settleTurn;
      yield* waitFor(() => fixture.fake.prompts.length === 1);
      expect(tui.exited).toBe(true);
      expect(fixture.fake.latest.spec.sessionRef).toBe(sessionOf(tui));
      expect(fixture.fake.prompts).toEqual(["One more thing."]);
    }).pipe(Effect.scoped),
  );

  it.effect("falls back to born Headless with an Attention item when the trust dialog shows", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui } = yield* birthing(fixture);
      tui.screen = TRUST_SCREEN;
      // No SessionStart: past about 3 s, the screen is read.
      yield* waitFor(() => fixture.fake.prompts.length === 1, { advance: "1 second" });

      expect(tui.screenReads).toBeGreaterThan(0);
      expect(tui.killed).toBe(true);
      const process = fixture.fake.latest;
      expect(process.spec.sessionRef).toBeUndefined();
      expect(process.prompts).toEqual(["Say hello."]);
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.lease).toMatchObject({ holder: "headless", pid: process.pid });
      const items = yield* fixture.regent.attention;
      expect(items).toMatchObject([{ kind: "birth-fallback", threadId: thread.id }]);
      expect(items[0].summary).toContain(NodeFS.realpathSync(fixture.alpha));
      expect(items[0].hint).toContain("never edits Claude's trust records");

      // Born Headless now: later starts never open a TUI again.
      yield* process.exit(0);
      yield* eventually(fixture.regent.show(thread.id), (d) => d.lease === null);
      yield* fixture.regent.send(thread.id, "Again.");
      yield* waitFor(() => fixture.fake.processes.length === 2);
      expect(fixture.tui.launches).toHaveLength(1);
      // Ben messaging the Thread clears the item.
      expect(yield* fixture.regent.attention).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps waiting for SessionStart while the screen shows no trust dialog", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui, hooks } = yield* birthing(fixture);
      tui.screen = "Claude Code is starting";
      yield* waitFor(() => tui.screenReads >= 2, { advance: "1 second" });
      expect(tui.killed).toBe(false);

      yield* hooks.sessionStart;
      yield* hooks.firstTurn("Say hello.", "Hello.");
      yield* waitFor(() => tui.exited);
      const born = yield* eventually(fixture.regent.show(thread.id), (d) => d.lease === null);
      expect(born.recentTurns).toMatchObject([{ status: "completed" }]);
      expect(yield* fixture.regent.attention).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("births again, in a new session, after a TUI that exits before its first turn", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* tui.exit;
      // The session never reached the model, so it is not born: the retry births a new one
      // rather than letting the Agent SDK make its first request.
      yield* waitFor(() => fixture.tui.launches.length === 2, { advance: "1 second" });
      const retry = fixture.tui.latest;
      expect(sessionOf(retry)).not.toBe(sessionOf(tui));
      expect(retry.spec.argv.at(-1)).toBe("Say hello.");
      expect(fixture.fake.processes).toHaveLength(0);
      yield* waitFor(() => retry.begun);
      expect((yield* fixture.regent.show(thread.id)).session.current).toBe(sessionOf(retry));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to born Headless with an Attention item when Rex cannot open a terminal",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup({ noRex: true });
        const thread = yield* fixture.regent.create();
        yield* fixture.regent.send(thread.id, "Say hello.");
        yield* waitFor(() => fixture.fake.prompts.length === 1);

        expect(fixture.fake.latest.spec.sessionRef).toBeUndefined();
        const items = yield* fixture.regent.attention;
        expect(items).toMatchObject([{ kind: "birth-fallback", threadId: thread.id }]);
        expect(items[0].summary).toContain("Rex could not open a terminal");
        expect(items[0].hint).toContain("regent doctor");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the Lease of a TUI that survives its kill", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ survivesKill: true });
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* fixture.regent.archive(thread.id);
      yield* waitFor(() => tui.killed);
      // The exit was never seen, so the Lease is not released (#1, "Lease").
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.lease).toMatchObject({ holder: "birth", pid: tui.pid });
    }).pipe(Effect.scoped),
  );

  it.effect("kills the TUI and leaves the Thread unborn when it never starts", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui } = yield* birthing(fixture);
      const first = sessionOf(tui);
      // 30 s with no SessionStart and no trust dialog fails the birth; the delivery retries.
      yield* waitFor(() => fixture.tui.launches.length === 2, { advance: "1 second" });

      expect(tui.killed).toBe(true);
      const retry = fixture.tui.latest;
      expect(sessionOf(retry)).not.toBe(first);
      yield* waitFor(() => retry.begun);
      expect(yield* fixture.regent.show(thread.id)).toMatchObject({
        session: { current: sessionOf(retry) },
        lease: { holder: "birth", pid: retry.pid },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("records a TUI that exits mid-turn, and continues the session Headless", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* hooks.fire("UserPromptSubmit", { prompt_id: "p1", prompt: "Say hello." });
      yield* tui.exit;

      yield* waitFor(() => fixture.fake.prompts.length === 1);
      expect(fixture.fake.latest.spec.sessionRef).toBe(sessionOf(tui));
      expect(fixture.fake.prompts[0]).toContain("Continue where you left off.");
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.session.current).toBe(sessionOf(tui));
      expect(detail.recentTurns.at(-1)).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("kills a TUI that ignores /exit", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ ignoreExit: true });
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* hooks.firstTurn("Say hello.", "Hello.");
      yield* waitFor(() => tui.submitted.length === 1);
      yield* waitFor(() => tui.exited, { advance: "1 second" });

      expect(tui.killed).toBe(true);
      const born = yield* eventually(fixture.regent.show(thread.id), (d) => d.lease === null);
      expect(born.recentTurns).toMatchObject([{ status: "completed" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("kills the TUI and releases the Lease when the Thread is archived mid-birth", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* hooks.fire("UserPromptSubmit", { prompt_id: "p1", prompt: "Say hello." });
      const archiving = yield* fixture.regent.archive(thread.id).pipe(Effect.forkScoped);
      yield* Fiber.join(archiving);

      yield* waitFor(() => tui.exited);
      expect(tui.killed).toBe(true);
      const detail = yield* eventually(fixture.regent.show(thread.id), (d) => d.lease === null);
      expect(detail.archivedAt).not.toBeNull();
      expect(fixture.fake.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("skips the hidden TUI for a Thread created --born headless", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create({ born: "headless" });
      yield* fixture.regent.send(thread.id, "Say hello.");
      yield* waitFor(() => fixture.fake.prompts.length === 1);
      expect(fixture.tui.launches).toHaveLength(0);
      expect(fixture.fake.latest.spec.sessionRef).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a hook from the TUI's session before its Lease or after its exit", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { thread, tui, hooks } = yield* birthing(fixture);
      yield* hooks.sessionStart;
      yield* hooks.firstTurn("Say hello.", "Hello.");
      yield* eventually(fixture.regent.show(thread.id), (d) => d.lease === null);
      // A straggling hook from the exited TUI cannot open a turn.
      yield* hooks.fire("UserPromptSubmit", { prompt_id: "p2", prompt: "late" });
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.recentTurns).toHaveLength(1);
      expect(tui.exited).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("a Daemon restarted during a birth", () => {
  it.effect("releases the birth Lease, leaves the Thread unborn, and births it again", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const crashed = yield* Scope.fork(yield* Effect.scope, "sequential");
      // A TUI that survives its kill keeps the Lease past the Daemon's end, as a crash leaves it.
      const before = yield* setup({ survivesKill: true }, stateDir).pipe(Scope.provide(crashed));
      const { thread, tui, hooks } = yield* birthing(before);
      yield* hooks.sessionStart;
      yield* Scope.close(crashed, Exit.void);
      expect(tui.killed).toBe(true);

      const after = yield* setup({}, stateDir);
      const detail = yield* after.regent.show(thread.id);
      expect(detail).toMatchObject({ lease: null, session: { current: null }, inboxCount: 1 });
      expect(detail.recentMessages).toMatchObject([{ body: "Say hello.", status: "pending" }]);

      yield* after.regent.send(thread.id, "Are you there?");
      yield* waitFor(() => after.tui.launches.length === 1 && after.tui.latest.begun);
      const reborn = after.tui.latest;
      expect(sessionOf(reborn)).not.toBe(sessionOf(tui));
      expect(reborn.spec.argv.at(-1)).toContain("Say hello.");
      expect(reborn.spec.argv.at(-1)).toContain("Are you there?");
    }).pipe(Effect.scoped),
  );
});
