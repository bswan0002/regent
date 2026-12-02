/**
 * The real attached-run wrapper process (ticket #9), `regent attach --here` (#157), run with the
 * command line the Layout was given, against an in-process Daemon. Its TUI is a small Node script
 * that records its env and exits. Also the real CLI's Origin and its refusal of `--here` in an
 * agent's shell.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the wrapper as a real child process and reads what its TUI recorded.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { setupAttach } from "./attachFixture.ts";
import { runCli } from "./cliProcess.ts";
import { tempStateDir } from "./harness.ts";
import { eventually, waitFor } from "./probe.ts";

/** Runs a command line to its exit, with no terminal. */
const run = (argv: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv) =>
  Effect.callback<number | null>((resume) => {
    const child = NodeChildProcess.spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.once("exit", (code) => resume(Effect.succeed(code)));
    return Effect.sync(() => child.kill("SIGKILL"));
  });

describe("the attached-run wrapper", () => {
  it.effect("runs the TUI with regent's and the Role's launch env and Detaches on its exit", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const envFile = NodePath.join(dir, "tui-env.json");
      const { layout, regent, idleThread, socketPath } = yield* setupAttach({
        tui: (spec) => ({
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({ argv: process.argv.slice(1), env: process.env })); process.exit(3);`,
            spec.sessionRef,
          ],
        }),
        // The Thread starts from general, which the Project file gives a [launch] env.
        projectToml: `[roles.general.launch]\nenv = { ROLE_VAR = "yes" }\n`,
      });
      const { thread, process: headless } = yield* idleThread;
      yield* regent.attach(thread.id);
      yield* waitFor(() => layout.opens.length === 1);
      const { request } = layout.opens[0]!;

      // The env of the pane the Layout opened: its own REX_*, and a tmux pane as a Layout script
      // in tmux would give. The Claude host-session variable is not the TUI's.
      const blockEnv = {
        ...process.env,
        REX_BLOCK: "block:own",
        REX_SERVER: "unix:///own.sock",
        TMUX_PANE: "%9",
        CLAUDECODE: "1",
        // The block is Ben's, not an agent's.
        REGENT_THREAD: "",
        REGENT_TOKEN: "",
      };
      expect(yield* run(request.command, request.cwd, blockEnv)).toBe(3);
      const recorded = JSON.parse(NodeFS.readFileSync(envFile, "utf8"));
      expect(recorded.argv).toEqual([headless.sessionRef]);
      expect(recorded.env).toMatchObject({
        REGENT_THREAD: thread.id,
        REGENT_SOCKET: socketPath,
        REGENT_TOKEN: expect.stringMatching(/^[0-9a-f]{64}$/),
        REGENT_ROOT: NodePath.resolve(import.meta.dirname, ".."),
        ROLE_VAR: "yes",
        REX_BLOCK: "block:own",
        REX_SERVER: "unix:///own.sock",
        TMUX_PANE: "%9",
      });
      expect(recorded.env.REGENT_HEADLESS).toBeUndefined();
      expect(recorded.env.CLAUDECODE).toBeUndefined();
      // The token reached the TUI over the socket, never through the command or the request.
      expect(JSON.stringify(request)).not.toContain(recorded.env.REGENT_TOKEN);
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.mode === "headless",
      );
      expect(detail.lease).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("sends this terminal's Rex block as the Origin, and --rex-block overrides it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { layout, regent, idleThread } = fixture;
      const { thread } = yield* idleThread;
      const env = {
        REGENT_STATE_DIR: fixture.dirs.stateDir,
        REGENT_CONFIG_DIR: fixture.configDir,
        REX_BLOCK: "block:typed-in",
      };
      const first = yield* Effect.promise(() => runCli(["attach", thread.id, "--json"], env));
      expect(first.stderr).toBe("");
      expect(JSON.parse(first.stdout)).toMatchObject({ outcome: "attaching" });
      yield* waitFor(() => layout.opens.length === 1);
      expect(layout.opens[0]!.request.origin).toEqual({ block: "block:typed-in" });
      expect((yield* regent.show(thread.id)).attach?.origin).toBe("block:typed-in");

      const other = yield* fixture.idleThread;
      yield* Effect.promise(() =>
        runCli(["attach", other.thread.id, "--rex-block", "block:focused"], env),
      );
      yield* waitFor(() => layout.opens.length === 2);
      expect(layout.opens[1]!.request.origin).toEqual({ block: "block:focused" });
    }).pipe(Effect.scoped),
  );

  it.effect("births a Thread in this terminal with new --attach --here, outside Rex", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const argvFile = NodePath.join(dir, "tui-argv.json");
      const fixture = yield* setupAttach({
        harness: "claude",
        tui: (spec) => ({
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(1))); process.exit(3);`,
            spec.sessionRef,
            spec.newSession === true ? "new" : "resume",
          ],
        }),
      });
      const env = {
        REGENT_STATE_DIR: fixture.dirs.stateDir,
        REGENT_CONFIG_DIR: fixture.configDir,
        REX_BLOCK: "",
      };
      const run = yield* Effect.promise(() =>
        runCli(["new", "--name", "here", "--attach", "--here"], env, fixture.alpha),
      );
      expect(run.code).toBe(3);
      expect(run.stdout).toMatch(/Created Thread alpha\/here/);
      const [sessionRef, how] = JSON.parse(NodeFS.readFileSync(argvFile, "utf8"));
      expect(how).toBe("new");
      const detail = yield* eventually(
        fixture.regent.show("alpha/here"),
        (detail) => detail.mode === "headless",
      );
      expect(detail.session.current).toBe(sessionRef);
      expect(fixture.layout.opens).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("closes its TUI when regent detach asks, and the exit Detaches the Thread", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const hupFile = NodePath.join(dir, "hup");
      const startedFile = NodePath.join(dir, "started");
      const fixture = yield* setupAttach({
        tui: () => ({
          command: process.execPath,
          args: [
            "-e",
            [
              `const fs = require("node:fs");`,
              `process.on("SIGHUP", () => { fs.writeFileSync(${JSON.stringify(hupFile)}, "hup"); process.exit(129); });`,
              `fs.writeFileSync(${JSON.stringify(startedFile)}, "up");`,
              `setInterval(() => {}, 1000);`,
            ].join(" "),
          ],
        }),
      });
      const { layout, regent, idleThread } = fixture;
      const { thread } = yield* idleThread;
      yield* regent.attach(thread.id);
      yield* waitFor(() => layout.opens.length === 1);
      const { request } = layout.opens[0]!;
      const wrapper = yield* run(request.command, request.cwd, {
        ...process.env,
        REGENT_THREAD: "",
        REGENT_TOKEN: "",
      }).pipe(Effect.forkScoped);
      yield* eventually(regent.show(thread.id), (detail) => detail.attach?.status === "running");
      yield* waitFor(() => NodeFS.existsSync(startedFile));

      const env = { REGENT_STATE_DIR: fixture.dirs.stateDir, REGENT_CONFIG_DIR: fixture.configDir };
      const detached = yield* Effect.promise(() => runCli(["detach", thread.id, "--json"], env));
      expect(detached.stderr).toBe("");
      expect(JSON.parse(detached.stdout)).toMatchObject({ outcome: "closing" });
      expect(yield* Fiber.join(wrapper)).toBe(129);
      expect(NodeFS.readFileSync(hupFile, "utf8")).toBe("hup");
      yield* eventually(regent.show(thread.id), (detail) => detail.mode === "headless");

      const again = yield* Effect.promise(() => runCli(["detach", thread.id], env));
      expect(again.code).toBe(0);
      expect(again.stdout).toMatch(/is not Attached; nothing to close/);
    }).pipe(Effect.scoped),
  );

  it("refuses --here in an agent's shell, before reaching the Daemon", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-"));
    const agentShell = {
      REGENT_STATE_DIR: stateDir,
      REGENT_THREAD: "thread-1",
      REGENT_TOKEN: "token",
      CLAUDE_CODE_SESSION_ID: "session-1",
    };
    for (const args of [
      ["attach", "worker", "--here"],
      ["new", "--attach", "--here"],
    ]) {
      const run = await runCli(args, agentShell);
      expect(run.code).toBe(1);
      expect(run.stderr).toMatch(/Only the human can run a Thread's TUI with --here/);
    }
    const started = NodeFS.existsSync(NodePath.join(stateDir, "daemon.sock"));
    await runCli(["daemon", "stop"], { REGENT_STATE_DIR: stateDir });
    NodeFS.rmSync(stateDir, { recursive: true, force: true });
    expect(started).toBe(false);
  });
});
