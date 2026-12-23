/**
 * The real attached-run wrapper process (ticket #9), `regent attach --here` (#157), run with the
 * command line the layout was given, against an in-process daemon. Its TUI is a small Node script
 * that records its env and exits. Also the CLI's origin and `regent detach`, run in-process
 * (`cliInProcess.ts`), and `regent create --attach --here`, which spawns the real CLI as the wrapper.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the wrapper as a real child process and reads what its TUI recorded.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { mergePathEntries } from "../src/env.ts";
import { entryFile } from "../src/regentFiles.ts";
import { setupAttach } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { isAlive, runCli } from "./cliProcess.ts";
import { tempStateDir } from "./harness.ts";
import { readOutsideDaemon, waitOutsideDaemon } from "./realWait.ts";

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

/** Sets or, for undefined, removes a variable of this process, the in-process daemon's. */
const putEnv = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

/** Sets a daemon variable from its current value until the scope closes; returns the new value. */
const setEnv = (name: string, next: (before: string | undefined) => string) => {
  const before = process.env[name];
  const value = next(before);
  return Effect.acquireRelease(
    Effect.sync(() => putEnv(name, value)),
    () => Effect.sync(() => putEnv(name, before)),
  ).pipe(Effect.as(value));
};

/** Attaches the Thread, the fixture's `opens`th attach, and runs its TUI in `pane` to its exit. */
const attachIn = Effect.fn("attachIn")(function* (
  world: Effect.Success<ReturnType<typeof setupAttach>>["world"],
  threadId: string,
  opens: number,
  pane: NodeJS.ProcessEnv,
) {
  yield* world.verbs.human.attach({ thread: { ref: threadId } });
  yield* world.layout.opened(opens);
  const { request } = world.layout.opens[opens - 1]!;
  expect(yield* run(request.command, request.cwd, pane)).toBe(3);
  yield* world.drain();
});

const inheritedNodeOptions = process.env.NODE_OPTIONS ?? "";

describe("the attached-run wrapper", () => {
  it.effect("runs the TUI with regent's and the role's launch env and detaches on its exit", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const envFile = NodePath.join(dir, "tui-env.json");
      const {
        idleThread,
        world: { layout, regent, verbs, socketPath, drain },
      } = yield* setupAttach({
        tui: (spec) => ({
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({ argv: process.argv.slice(1), env: process.env })); process.exit(3);`,
            spec.sessionRef,
          ],
        }),
        // The Thread starts from general, which the project file gives a [launch] env.
        projectToml: `[roles.general.launch]\nenv = { ROLE_VAR = "yes" }\n`,
      });
      const { thread, process: headless } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const { request } = layout.opens[0]!;

      // The env of the pane the layout opened: its own REX_*, and a tmux pane as a layout script
      // in tmux would give. The Claude host-session variable is not the TUI's.
      const blockEnv = {
        ...process.env,
        REX_BLOCK: "block:own",
        REX_SERVER: "unix:///own.sock",
        TMUX_PANE: "%9",
        CLAUDECODE: "1",
        // The block is the user's, not an agent's.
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
        REGENT_CHANNEL_SERVER: entryFile("claudeChannel"),
        REGENT_CLI: entryFile("cli"),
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

  it.effect(
    "runs the TUI on the Thread's PATH, the role's then the daemon's, never the pane's (#214, #497)",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const bin = NodePath.join(dir, "bin");
        const recordFile = NodePath.join(dir, "tui.txt");
        NodeFS.mkdirSync(bin);
        NodeFS.writeFileSync(
          NodePath.join(bin, "regent-fake-tui"),
          `#!/bin/sh\nprintf '%s\\n%s\\n%s\\n' "$0" "$1" "$PATH" > ${JSON.stringify(recordFile)}\nexit 3\n`,
          { mode: 0o755 },
        );
        // The in-process daemon's PATH has the harness, as the user's daemon has theirs.
        const daemonPath = yield* setEnv(
          "PATH",
          (path) => `${bin}${NodePath.delimiter}${path ?? ""}`,
        );
        const role = (path: string) => `[roles.general.launch]\nenv = { PATH = "${path}" }\n`;
        const { idleThread, world } = yield* setupAttach({
          tui: (spec) => ({ command: "regent-fake-tui", args: [spec.sessionRef] }),
          projectToml: role("/role/bin"),
        });
        const { thread, process: headless } = yield* idleThread;
        // Rex's PATH, as a pane `session.new_layer` opens has: /usr/bin before the daemon's tools.
        const pane = { ...process.env, PATH: "/usr/bin:/bin", REGENT_THREAD: "", REGENT_TOKEN: "" };
        const attach = Effect.fn("attach")(function* (opens: number) {
          yield* attachIn(world, thread.id, opens, pane);
          return NodeFS.readFileSync(recordFile, "utf8").split("\n");
        });

        const [command, sessionRef, path] = yield* attach(1);
        expect(command).toBe(NodePath.join(bin, "regent-fake-tui"));
        expect(sessionRef).toBe(headless.sessionRef);
        expect(path).toBe(mergePathEntries("/role/bin", daemonPath));

        // An edit to the role reaches the Thread at its next launch, not its creation-time copy.
        const projectFile = NodePath.join(world.configDir, "projects", "alpha.toml");
        NodeFS.writeFileSync(
          projectFile,
          NodeFS.readFileSync(projectFile, "utf8").replace(role("/role/bin"), role("/edited/bin")),
        );
        expect((yield* attach(2))[2]).toBe(mergePathEntries("/edited/bin", daemonPath));
      }).pipe(Effect.scoped),
  );

  it.effect("takes the TUI's color controls from its pane, absence included, not the daemon", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const envFile = NodePath.join(dir, "tui-env.json");
      // The in-process daemon's, as one an agent's shell started has.
      yield* setEnv("NO_COLOR", () => "daemon");
      const { idleThread, world } = yield* setupAttach({
        tui: () => ({
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env)); process.exit(3);`,
          ],
        }),
      });
      const { thread } = yield* idleThread;
      const colorPane: NodeJS.ProcessEnv = {
        ...process.env,
        REGENT_THREAD: "",
        REGENT_TOKEN: "",
      };
      delete colorPane["NO_COLOR"];
      const attach = Effect.fn("attach")(function* (opens: number, pane: NodeJS.ProcessEnv) {
        yield* attachIn(world, thread.id, opens, pane);
        return JSON.parse(NodeFS.readFileSync(envFile, "utf8"));
      });

      expect(yield* attach(1, colorPane)).not.toHaveProperty("NO_COLOR");
      expect(yield* attach(2, { ...colorPane, NO_COLOR: "pane" })).toHaveProperty(
        "NO_COLOR",
        "pane",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("sends this terminal's Rex block as the origin, and --rex-block overrides it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent },
      } = fixture;
      const { thread } = yield* idleThread;
      const cli = makeCli(fixture.world);
      const shell = { env: { REX_BLOCK: "block:typed-in" } };
      const first = yield* cli.run(["attach", thread.id, "--json"], shell);
      expect(first.stderr).toBe("");
      expect(JSON.parse(first.stdout)).toMatchObject({ outcome: "attaching" });
      yield* layout.opened(1);
      expect(layout.opens[0]!.request.origin).toEqual({ block: "block:typed-in" });
      expect((yield* regent.show(thread.id)).attach?.origin).toBe("block:typed-in");

      const other = yield* fixture.idleThread;
      yield* cli.run(["attach", other.thread.id, "--rex-block", "block:focused"], shell);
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
        REGENT_STATE_DIR: fixture.world.stateDir,
        REGENT_CONFIG_DIR: fixture.world.configDir,
        REX_BLOCK: "",
      };
      // Spawned: with --here the CLI is the wrapper, which runs the TUI as its child and takes
      // over its own process's SIGHUP, SIGINT and SIGTERM.
      const run = yield* Effect.promise(() =>
        runCli(["create", "--name", "here", "--attach", "--here"], env, fixture.alpha),
      );
      expect(run.code).toBe(3);
      expect(run.stdout).toMatch(/Created Thread alpha:here/);
      const [sessionRef, how] = JSON.parse(NodeFS.readFileSync(argvFile, "utf8"));
      expect(how).toBe("new");
      yield* fixture.world.drain();
      const detail = yield* fixture.world.regent.show("alpha:here");
      expect(detail.mode).toBe("headless");
      expect(detail.session.current).toBe(sessionRef);
      expect(fixture.world.layout.opens).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("births a Thread here from a role that attaches, without --attach (#833)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const argvFile = NodePath.join(dir, "tui-argv.json");
      const fixture = yield* setupAttach({
        harness: "claude",
        projectToml: '[roles.paired]\ndescription = "Pairs."\nattach = true\n',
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
        REGENT_STATE_DIR: fixture.world.stateDir,
        REGENT_CONFIG_DIR: fixture.world.configDir,
        REX_BLOCK: "",
      };
      const run = yield* Effect.promise(() =>
        runCli(["create", "--role", "paired", "--name", "here", "--here"], env, fixture.alpha),
      );
      expect(run.code).toBe(3);
      expect(run.stdout).toMatch(/Created Thread alpha:here/);
      const [, how] = JSON.parse(NodeFS.readFileSync(argvFile, "utf8"));
      expect(how).toBe("new");
      yield* fixture.world.drain();
      expect(fixture.world.layout.opens).toHaveLength(0);

      // A role that does not attach has no TUI to run here: nothing is created.
      const plain = yield* Effect.promise(() =>
        runCli(["create", "--name", "plain", "--here"], env, fixture.alpha),
      );
      expect(plain.code).not.toBe(0);
      expect(plain.stderr).toMatch(/does not set attach = true/);
      expect(plain.stdout).not.toContain("Created Thread");
    }).pipe(Effect.scoped),
  );

  it.effect("closes its TUI when regent detach asks, and the exit detaches the Thread", () =>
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
      const {
        idleThread,
        world: { layout, regent, verbs },
      } = fixture;
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const { request } = layout.opens[0]!;
      const wrapper = yield* run(request.command, request.cwd, {
        ...process.env,
        REGENT_THREAD: "",
        REGENT_TOKEN: "",
      }).pipe(Effect.forkScoped);
      yield* readOutsideDaemon(
        "the wrapper reports the TUI running",
        regent.show(thread.id),
        (detail) => detail.attach?.status === "running",
      );
      yield* waitOutsideDaemon("the TUI writes its started file", () =>
        NodeFS.existsSync(startedFile),
      );

      const cli = makeCli(fixture.world);
      const detached = yield* cli.run(["detach", thread.id, "--json"]);
      expect(detached.stderr).toBe("");
      expect(JSON.parse(detached.stdout)).toMatchObject({ outcome: "closing" });
      expect(yield* Fiber.join(wrapper)).toBe(129);
      expect(NodeFS.readFileSync(hupFile, "utf8")).toBe("hup");
      yield* fixture.world.drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");

      const again = yield* cli.run(["detach", thread.id]);
      expect(again.code).toBe(0);
      expect(again.stdout).toMatch(/is not attached; nothing to close/);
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
        const {
          idleThread,
          world: { layout, regent, verbs },
        } = fixture;
        const { thread } = yield* idleThread;
        yield* verbs.human.attach({ thread: { ref: thread.id } });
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
          yield* readOutsideDaemon(
            "the wrapper reports the TUI running",
            regent.show(thread.id),
            (detail) => detail.attach?.status === "running",
          );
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
        // Only the wrapper's exit report detaches, and it came before the wrapper's exit.
        const detail = yield* regent.show(thread.id);
        expect(detail.mode).toBe("headless");
        expect(detail.lease).toBeNull();
      }).pipe(Effect.scoped),
  );
});
