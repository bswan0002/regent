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
import { isAlive, runCli } from "./cliProcess.ts";
import { tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";

/**
 * Starts a command line with no terminal and returns it running, with its exit code. It is killed
 * when the scope closes if it has not exited.
 */
const start = (argv: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const child = NodeChildProcess.spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }),
    );
    return { child, exited: Effect.promise(() => exited) };
  });

/** Runs a command line to its exit, with no terminal. */
const run = (argv: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv) =>
  Effect.scoped(Effect.flatMap(start(argv, cwd, env), (started) => started.exited));

/** Sets this process's PATH, the in-process Daemon's, from its current value; returns that. */
const setPath = (next: (before: string | undefined) => string | undefined) => {
  const before = process.env["PATH"];
  const value = next(before);
  if (value === undefined) delete process.env["PATH"];
  else process.env["PATH"] = value;
  return before;
};

const inheritedNodeOptions = process.env.NODE_OPTIONS ?? "";

describe("the attached-run wrapper", () => {
  it.effect("runs the TUI with regent's and the Role's launch env and Detaches on its exit", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const envFile = NodePath.join(dir, "tui-env.json");
      const { layout, regent, verbs, idleThread, socketPath, drain } = yield* setupAttach({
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
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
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
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.lease).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("finds the Harness on the Daemon's PATH when the pane's PATH lacks it (#214)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const bin = NodePath.join(dir, "bin");
      const recordFile = NodePath.join(dir, "tui.txt");
      NodeFS.mkdirSync(bin);
      NodeFS.writeFileSync(
        NodePath.join(bin, "regent-fake-tui"),
        `#!/bin/sh\nprintf '%s\\n%s\\n' "$0" "$1" > ${JSON.stringify(recordFile)}\nexit 3\n`,
        { mode: 0o755 },
      );
      // The in-process Daemon's PATH has the Harness, as Ben's Daemon has his.
      yield* Effect.acquireRelease(
        Effect.sync(() => setPath((before) => `${bin}${NodePath.delimiter}${before ?? ""}`)),
        (before) => Effect.sync(() => setPath(() => before)),
      );
      const { layout, verbs, idleThread } = yield* setupAttach({
        tui: (spec) => ({ command: "regent-fake-tui", args: [spec.sessionRef] }),
      });
      const { thread, process: headless } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const { request } = layout.opens[0]!;

      // Rex's bare PATH, as a pane `session.new_layer` opens has.
      const pane = { ...process.env, PATH: "/usr/bin:/bin", REGENT_THREAD: "", REGENT_TOKEN: "" };
      expect(yield* run(request.command, request.cwd, pane)).toBe(3);
      expect(NodeFS.readFileSync(recordFile, "utf8")).toBe(
        `${NodePath.join(bin, "regent-fake-tui")}\n${headless.sessionRef}\n`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("gives the TUI the pane's PATH, then the Daemon's entries the pane lacks (#220)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const [paneOnly, daemonOnly, shared] = ["pane", "daemon", "shared"].map((name) => {
        const bin = NodePath.join(dir, name);
        NodeFS.mkdirSync(bin);
        return bin;
      }) as [string, string, string];
      const recordFile = NodePath.join(dir, "path.txt");
      const tui = NodePath.join(dir, "tui");
      NodeFS.writeFileSync(
        tui,
        `#!/bin/sh\nprintf '%s' "$PATH" > ${JSON.stringify(recordFile)}\nexit 3\n`,
        { mode: 0o755 },
      );
      // The in-process Daemon's PATH.
      yield* Effect.acquireRelease(
        Effect.sync(() => setPath(() => [daemonOnly, shared, "/usr/bin", "/bin"].join(":"))),
        (before) => Effect.sync(() => setPath(() => before)),
      );
      const { layout, verbs, idleThread } = yield* setupAttach({
        tui: () => ({ command: tui, args: [] }),
      });
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const { request } = layout.opens[0]!;

      const panePath = [paneOnly, "/usr/bin", "/bin", shared].join(":");
      const pane = { ...process.env, PATH: panePath, REGENT_THREAD: "", REGENT_TOKEN: "" };
      expect(yield* run(request.command, request.cwd, pane)).toBe(3);
      // `shared` keeps the pane's place, after `/bin`, not the Daemon's, before `/usr/bin`.
      expect(NodeFS.readFileSync(recordFile, "utf8")).toBe(`${panePath}:${daemonOnly}`);
    }).pipe(Effect.scoped),
  );

  it.effect("gives the TUI a Role's PATH first, then the pane's (#220)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const recordFile = NodePath.join(dir, "path.txt");
      const tui = NodePath.join(dir, "tui");
      NodeFS.writeFileSync(
        tui,
        `#!/bin/sh\nprintf '%s' "$PATH" > ${JSON.stringify(recordFile)}\nexit 3\n`,
        { mode: 0o755 },
      );
      const { layout, verbs, idleThread } = yield* setupAttach({
        tui: () => ({ command: tui, args: [] }),
        // The Thread starts from general. Its Headless process gets this PATH, not the Daemon's.
        projectToml: `[roles.general.launch]\nenv = { PATH = "/role/bin:/bin" }\n`,
      });
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const { request } = layout.opens[0]!;

      const pane = {
        ...process.env,
        PATH: "/pane/bin:/usr/bin:/bin",
        REGENT_THREAD: "",
        REGENT_TOKEN: "",
      };
      expect(yield* run(request.command, request.cwd, pane)).toBe(3);
      expect(NodeFS.readFileSync(recordFile, "utf8")).toBe("/role/bin:/bin:/pane/bin:/usr/bin");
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
      yield* layout.opened(1);
      expect(layout.opens[0]!.request.origin).toEqual({ block: "block:typed-in" });
      expect((yield* regent.show(thread.id)).attach?.origin).toBe("block:typed-in");

      const other = yield* fixture.idleThread;
      yield* Effect.promise(() =>
        runCli(["attach", other.thread.id, "--rex-block", "block:focused"], env),
      );
      yield* layout.opened(2);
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
      yield* fixture.drain();
      const detail = yield* fixture.regent.show("alpha/here");
      expect(detail.mode).toBe("headless");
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
      const { layout, regent, verbs, idleThread } = fixture;
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const { request } = layout.opens[0]!;
      const wrapper = yield* run(request.command, request.cwd, {
        ...process.env,
        REGENT_THREAD: "",
        REGENT_TOKEN: "",
      }).pipe(Effect.forkScoped);
      // The Attach's open effect runs until the wrapper reports the TUI running, so the drain
      // waits for that report.
      yield* fixture.drain();
      expect((yield* regent.show(thread.id)).attach?.status).toBe("running");
      yield* waitOutsideDaemon("the TUI writes its started file", () =>
        NodeFS.existsSync(startedFile),
      );

      const env = { REGENT_STATE_DIR: fixture.dirs.stateDir, REGENT_CONFIG_DIR: fixture.configDir };
      const detached = yield* Effect.promise(() => runCli(["detach", thread.id, "--json"], env));
      expect(detached.stderr).toBe("");
      expect(JSON.parse(detached.stdout)).toMatchObject({ outcome: "closing" });
      expect(yield* Fiber.join(wrapper)).toBe(129);
      expect(NodeFS.readFileSync(hupFile, "utf8")).toBe("hup");
      yield* fixture.drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");

      const again = yield* Effect.promise(() => runCli(["detach", thread.id], env));
      expect(again.code).toBe(0);
      expect(again.stdout).toMatch(/is not Attached; nothing to close/);
    }).pipe(Effect.scoped),
  );

  // #209: a SIGTERM to the wrapper goes on to the TUI, and the wrapper waits for the TUI's exit and
  // reports it, whether it arrives as the spawn returns (the preload) or while the TUI runs. As the
  // spawn returns, the TUI has no handler yet, so the SIGTERM kills it.
  it.effect.each(["as the TUI's spawn returns", "while the TUI runs"] as const)(
    "passes on a SIGTERM that reaches it %s, and outlives the TUI",
    (when) =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const termFile = NodePath.join(dir, "term");
        const pidFile = NodePath.join(dir, "tui-pid");
        const fixture = yield* setupAttach({
          tui: () => ({
            command: process.execPath,
            args: [
              "-e",
              [
                `const fs = require("node:fs");`,
                // It takes a while to exit, so a wrapper that does not wait for it exits first.
                `process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(termFile)}, "term"); setTimeout(() => process.exit(7), 500); });`,
                `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
                // It exits once the wrapper is gone, so a wrapper that leaves it running orphans
                // nothing and holds no pipe of the test's.
                `const parent = process.ppid;`,
                `setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 100);`,
              ].join(" "),
            ],
          }),
        });
        const { layout, regent, verbs, idleThread } = fixture;
        const { thread } = yield* idleThread;
        yield* verbs.ben.attach({ thread: { ref: thread.id } });
        yield* layout.opened(1);
        const { request } = layout.opens[0]!;
        const preload = NodePath.resolve(import.meta.dirname, "fixtures/sigterm-after-spawn.ts");
        const env = {
          ...process.env,
          REGENT_THREAD: "",
          REGENT_TOKEN: "",
          ...(when === "as the TUI's spawn returns"
            ? { NODE_OPTIONS: `${inheritedNodeOptions} --import="${preload}"` }
            : {}),
        };
        const wrapper = yield* start(request.command, request.cwd, env);
        if (when === "while the TUI runs") {
          // The Attach's open effect runs until the wrapper reports the TUI running, so the
          // drain waits for that report.
          yield* fixture.drain();
          expect((yield* regent.show(thread.id)).attach?.status).toBe("running");
          yield* waitOutsideDaemon("the TUI writes its pid file", () => NodeFS.existsSync(pidFile));
          wrapper.child.kill("SIGTERM");
        }

        // The TUI runs until a SIGTERM ends it, so the wrapper's exit shows the SIGTERM reached it.
        // 130, as for any regent command a signal interrupts, but only after the TUI's exit.
        expect(yield* wrapper.exited).toBe(130);
        if (when === "while the TUI runs") {
          expect(NodeFS.readFileSync(termFile, "utf8")).toBe("term");
          expect(isAlive(Number(NodeFS.readFileSync(pidFile, "utf8")))).toBe(false);
        }
        // Only the wrapper's exit report Detaches, and it came before the wrapper's exit.
        const detail = yield* regent.show(thread.id);
        expect(detail.mode).toBe("headless");
        expect(detail.lease).toBeNull();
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
