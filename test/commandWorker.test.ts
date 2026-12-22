/**
 * The executable (not an explicit node invocation) against an isolated Daemon.
 * Node on the caller's PATH exits 89 so a silent fallback cannot pass a hosted test.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The actual shell client with its own environment, cwd and pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { tempStateDir } from "./harness.ts";
import { piTurn, setupCreate, startedBatch } from "./createFixture.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { Fleet, ThreadList } from "../src/threads/operations.ts";
import { ThreadPeek } from "../src/headless/operations.ts";
import { BUILD_VERSION, makeLineSplitter } from "../src/protocol.ts";
import { setupFamily } from "./attachFixture.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { BIN, isAlive, runCli } from "./cliProcess.ts";
import { makeWorld } from "./world.ts";

const client = (world: { root: string; stateDir: string; configDir: string }) => {
  const bin = NodePath.join(world.root, "local-bin");
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(bin, "node"), "#!/bin/sh\nexit 89\n", { mode: 0o755 });
  const env = {
    HOME: world.root,
    PATH: bin + ":/usr/bin:/bin",
    REGENT_STATE_DIR: world.stateDir,
    REGENT_CONFIG_DIR: world.configDir,
    REGENT_BUILD: BUILD_VERSION,
  };
  const start = (argv: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    const child = NodeChildProcess.spawn(BIN, argv, {
      cwd: options.cwd ?? world.root,
      env: { ...env, ...options.env },
    });
    const result = { stdout: "", stderr: "" };
    const first = Promise.withResolvers<string>();
    child.stdout.setEncoding("utf8").on("data", (part: string) => {
      result.stdout += part;
      first.resolve(result.stdout);
    });
    child.stderr.setEncoding("utf8").on("data", (part: string) => (result.stderr += part));
    const exit = new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => {
          first.resolve(result.stderr);
          resolve({ ...result, code });
        });
      },
    );
    return { child, first: first.promise, exit, result };
  };
  const spawn = (argv: string[], options?: Parameters<typeof start>[1]) =>
    Effect.acquireRelease(
      Effect.sync(() => start(argv, options)),
      ({ child }) =>
        Effect.sync(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }),
    );
  const run = Effect.fn("shell.run")(function* (
    argv: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string } = {},
  ) {
    const { child, exit } = yield* spawn(argv, options);
    child.stdin.end(options.stdin ?? "");
    return yield* Effect.promise(() => exit);
  });
  return { spawn, run, env };
};

it.live("matches Node for output, errors and caller cwd, and reads stdin only on demand", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ projects: { demo: "" } });
    const { run, env, spawn } = client(world);
    const cwd = world.dir("demo/sub");
    const { exit } = yield* spawn(["list", "--json"], { cwd }); // stdin stays open
    const empty = yield* Effect.promise(() => exit);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout)).toMatchObject({ project: "demo", threads: [] });
    const stdin =
      " ".repeat(65539) +
      JSON.stringify([
        { name: "one", task: "first" },
        { name: "two", task: "second" },
      ]);
    const created = yield* run(["create", "--targets", "-", "--json"], { cwd, stdin });
    expect(created.code, created.stderr + created.stdout).toBe(0);
    yield* world.drain();
    for (const args of [
      ["list", "--json"],
      ["list"],
      ["show", "one", "--json"],
      ["show", "missing"],
      ["list", "--unknown", "--json"],
      ["show", "two\n🌕", "--json"],
      ["show", "", "--json"],
    ]) {
      const direct = yield* Effect.promise(() => runCli(args, env, cwd));
      expect(yield* run(args, { cwd })).toEqual(direct);
    }
    const zones = ["Asia/Tokyo", "America/Los_Angeles"];
    const clocks = yield* Effect.forEach(
      zones,
      (TZ) => run(["show", "one"], { cwd, env: { TZ } }),
      { concurrency: "unbounded" },
    );
    expect(clocks[0]!.stdout).not.toBe(clocks[1]!.stdout);
    for (const [i, TZ] of zones.entries()) {
      const direct = yield* Effect.promise(() => runCli(["show", "one"], { ...env, TZ }, cwd));
      expect(clocks[i]).toEqual(direct);
    }
    const noBody = yield* run(["send", "one", "-"], { cwd });
    expect(noBody.stderr).toContain("stdin is empty");
  }).pipe(Effect.scoped),
);

it.live("keeps the agent, hook and human separate while they run concurrently", () =>
  Effect.gen(function* () {
    const { world, child, asParent, attachRunning } = yield* setupFamily();
    yield* attachRunning(child.id);
    const { run } = client(world);
    const env = {
      REGENT_THREAD: asParent.threadId,
      REGENT_TOKEN: asParent.token,
      PI_SESSION_FILE: asParent.session,
    };
    const [agent, hook, human] = yield* Effect.all(
      [
        run(["detach", child.id, "--json"], { env }),
        run(["list", "--json"], { env: { REGENT_HOOK_CREDENTIAL: "unknown" } }),
        run(["list", "--json"]),
      ],
      { concurrency: "unbounded" },
    );
    expect(agent.code, agent.stdout).toBe(2);
    expect(JSON.parse(agent.stdout)).toMatchObject({ outcome: "kept" });
    expect(hook.code).toBe(1);
    expect(hook.stdout).toContain("hook credential");
    expect(human.code).toBe(0);
    expect((yield* run(["list"])).code).toBe(0);
  }).pipe(Effect.scoped),
);

it.live("uses the caller's HOME, relative config and Git for project files", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const { run } = client(world);
    const home = world.dir("another");
    const cwd = world.dir("another/repo/sub");
    const root = world.dir("another/repo");
    const env = { HOME: home, REGENT_CONFIG_DIR: "../../cfg" };
    NodeFS.writeFileSync(
      NodePath.join(world.root, "local-bin", "git"),
      '#!/bin/sh\ncase "$*" in *--show-toplevel*) echo "$HOME/repo";; esac\n',
      { mode: 0o755 },
    );
    const added = yield* run(["project", "add", "--json"], { cwd, env });
    expect(added.code, added.stderr + added.stdout).toBe(0);
    const projects = yield* run(["project", "list", "--json"], { cwd, env });
    expect(JSON.parse(projects.stdout)).toMatchObject({
      projects: [{ root: NodeFS.realpathSync(root), status: "ok" }],
    });
    expect(JSON.parse((yield* run(["project", "list", "--json"])).stdout)).toEqual({
      projects: [],
    });
  }).pipe(Effect.scoped),
);

it.live.each(["SIGINT", "SIGKILL"] as const)(
  "streams peek and ends the subscription on %s",
  (signal) =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<void>();
      const world = yield* makeWorld({
        instrument: (modules) => ({
          ...modules,
          headless: Effect.map(modules.headless, (module) => {
            const peek = module.streams![ThreadPeek.name]!;
            return {
              ...module,
              streams: {
                ...module.streams,
                [ThreadPeek.name]: {
                  ...peek,
                  run: (input: unknown) =>
                    Effect.andThen(
                      Effect.addFinalizer(() => Deferred.succeed(ended, undefined)),
                      peek.run(input),
                    ),
                },
              },
            };
          }),
        }),
      });
      const { run, spawn } = client(world);
      expect((yield* run(["create", "--name", "one"])).code).toBe(0);
      const { child, first, exit } = yield* spawn(["peek", "one", "--json"]);
      expect(yield* Effect.promise(() => first)).toContain('"type":"snapshot"');
      expect((yield* run(["list"])).code).toBe(0);
      child.kill(signal);
      yield* Effect.promise(() => exit);
      yield* Deferred.await(ended);
      yield* world.drain();
    }).pipe(Effect.scoped),
);

it.live(
  "falls back before dispatch for an absent or different build, terminal and local commands",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const { run } = client(world);
      for (const args of [
        ["tui"],
        ["init"],
        ["upgrade"],
        ["doctor"],
        ["daemon", "stop"],
        ["attach", "one", "--here"],
        ["create", "--here"],
        ["custom"],
      ]) {
        expect((yield* run(args)).code, args.join(" ")).toBe(89);
      }
      expect((yield* run(["list"], { env: { REGENT_BUILD: "different" } })).code).toBe(89);
      expect((yield* run(["list"], { env: { REGENT_STATE_DIR: world.dir("empty") } })).code).toBe(
        89,
      );
      expect((yield* run(["list"])).code).toBe(0);
    }).pipe(Effect.scoped),
);

it.live("a stalled Git cannot block another command and dies when its shell disconnects", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const { run, spawn } = client(world);
    const log = NodePath.join(world.root, "git.pid");
    NodeFS.writeFileSync(
      NodePath.join(world.root, "local-bin", "git"),
      '#!/bin/sh\necho $$ > "$HOME/git.pid"\nexec /bin/sleep 30\n',
      { mode: 0o755 },
    );
    const { child, exit } = yield* spawn(["project", "add", "--name", "cancelled"], {
      cwd: world.dir("git-project"),
    });
    yield* waitOutsideDaemon(
      "the CLI worker starts the caller's git",
      () => NodeFS.existsSync(log) && NodeFS.statSync(log).size > 0,
    );
    const pid = Number(NodeFS.readFileSync(log, "utf8"));
    expect(isAlive(pid)).toBe(true);
    expect((yield* run(["list"])).code).toBe(0);
    child.kill("SIGINT");
    yield* Effect.promise(() => exit);
    yield* waitOutsideDaemon("the interrupted Git subprocess exits", () => !isAlive(pid));
    expect(NodeFS.existsSync(NodePath.join(world.configDir, "projects", "cancelled.toml"))).toBe(
      false,
    );
  }).pipe(Effect.scoped),
);

// Permit a Node exec only after the hosting Daemon has gone away.
const permitResume = (root: string) =>
  NodeFS.writeFileSync(
    NodePath.join(root, "local-bin", "node"),
    `#!/bin/sh\n[ "$REGENT_CLI_RESUME" = 1 ] || exit 89\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );

it.live("a watch keeps its scope and suppresses the first duplicate after a restart", () =>
  Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const first = yield* Scope.fork(yield* Effect.scope, "sequential");
    const before = yield* makeWorld({ ...dirs, projects: { demo: "" } }).pipe(Scope.provide(first));
    const { spawn, run } = client(before);
    permitResume(dirs.root);
    const watch = yield* spawn(["list", "--watch", "--json"], { cwd: before.dir("demo/sub") });
    const initial = yield* Effect.promise(() => watch.first);
    expect(JSON.parse(initial)).toEqual({ project: "demo", threads: [], problems: [] });
    yield* Scope.close(first, Exit.void);
    const subscribed = yield* Deferred.make<void>();
    const after = yield* makeWorld({
      ...dirs,
      instrument: (modules) => ({
        ...modules,
        threads: Effect.map(modules.threads, (module) => {
          const fleet = module.streams![Fleet.name]!;
          return {
            ...module,
            streams: {
              ...module.streams,
              [Fleet.name]: {
                ...fleet,
                run: (input: unknown) =>
                  fleet.run(input).pipe(Effect.tap(() => Deferred.succeed(subscribed, undefined))),
              },
            },
          };
        }),
      }),
    });
    yield* Deferred.await(subscribed);
    expect((yield* run(["create", "--name", "new"], { cwd: after.dir("demo") })).code).toBe(0);
    yield* after.drain();
    yield* waitOutsideDaemon(
      "watch prints the new Thread after resubscribing",
      () => watch.result.stdout.includes('"name":"new"') || watch.child.exitCode !== null,
    );
    expect(
      watch.result.stdout.trim().split("\n"),
      watch.result.stdout + watch.result.stderr,
    ).toHaveLength(2);
    expect(watch.result.stdout).toContain('"name":"new"');
    watch.child.kill("SIGINT");
    yield* Effect.promise(() => watch.exit);
  }).pipe(Effect.scoped),
);

it.live("a hosted batch wait prints each ending once across a Daemon restart", () =>
  Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const first = yield* Scope.fork(yield* Effect.scope, "sequential");
    const { world } = yield* setupCreate(dirs).pipe(Scope.provide(first));
    const { spawn } = client(world);
    permitResume(dirs.root);
    const batch = startedBatch(
      yield* world.verbs.human.create({
        where: { project: "alpha" },
        targets: ["a", "b"].map((name) => ({ task: name, name })),
        wake: "each",
      }),
    );
    const [one, two] = batch.children;
    const process = yield* world.processOf(world.pi, one!.thread.id);
    yield* world.drain();
    const wait = yield* spawn(["wait", batch.batchId, "--json"]);
    yield* piTurn(process, "first");
    yield* world.drain();
    expect(yield* Effect.promise(() => wait.first)).toContain(one!.requestId);
    yield* Scope.close(first, Exit.void);
    const { world: after } = yield* setupCreate(dirs);
    yield* after.regent.archive(two!.thread.id);
    yield* after.drain();
    const output = yield* Effect.promise(() => wait.exit);
    expect(output.code, output.stderr).toBe(0);
    expect(
      output.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).id),
    ).toEqual([one!.requestId, two!.requestId]);
  }).pipe(Effect.scoped),
);

it.live("interrupts a pending query when its caller leaves, freeing the sole reader", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    let hold = true;
    const world = yield* makeWorld({
      instrument: (modules) => ({
        ...modules,
        threads: Effect.map(modules.threads, (module) => {
          const list = module.queries![ThreadList.name]!;
          return {
            ...module,
            queries: {
              ...module.queries,
              [ThreadList.name]: {
                ...list,
                run: (input: unknown, options: Parameters<typeof list.run>[1]) =>
                  hold
                    ? Deferred.succeed(entered, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                      )
                    : list.run(input, options),
              },
            },
          };
        }),
      }),
    });
    const { spawn, run } = client(world);
    const list = yield* spawn(["list"]);
    yield* Deferred.await(entered);
    hold = false;
    list.child.kill("SIGINT");
    yield* Effect.promise(() => list.exit);
    yield* Deferred.await(interrupted);
    expect((yield* run(["list"])).code).toBe(0);
  }).pipe(Effect.scoped),
);

it.live("a wait times out with its open id and leaves an explicitly stopped Daemon down", () =>
  Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const first = yield* Scope.fork(yield* Effect.scope, "sequential");
    const { world } = yield* setupCreate(dirs).pipe(Scope.provide(first));
    const { spawn } = client(world);
    permitResume(dirs.root);
    const created = yield* world.verbs.human.create({
      where: { project: "alpha" },
      name: "pending",
      task: "wait",
    });
    yield* world.drain();
    const id = created.requestId!;
    const wait = yield* spawn(["wait", id, "--timeout", "2s"]);
    yield* waitOutsideDaemon(
      "the shell reports the initial open Request",
      () => wait.result.stderr.includes("Waiting for Request") || wait.child.exitCode !== null,
    );
    expect(wait.result.stderr).toContain(id);
    yield* Scope.close(first, Exit.void);
    const output = yield* Effect.promise(() => wait.exit);
    expect(output.code, output.stderr).toBe(2);
    expect(output.stdout).toContain(`still open: ${id}`);
    expect(NodeFS.existsSync(NodePath.join(world.stateDir, "daemon.sock"))).toBe(false);
  }).pipe(Effect.scoped),
);

it.live("negotiates before sending credentials and never replays an accepted create", () =>
  Effect.gen(function* () {
    const root = yield* tempStateDir;
    const { run } = client({ root, stateDir: root, configDir: root });
    const lines: string[] = [];
    const server = NodeNet.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on(
        "data",
        makeLineSplitter((line) => {
          lines.push(line);
          if (line === `run/1 ${BUILD_VERSION} create`) socket.write("R");
          else if (line.startsWith("run/1 ")) socket.end("N");
          else socket.end(); // no exit frame, so the outcome is unknown
        }),
      );
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close();
      }),
    );
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(NodePath.join(root, "daemon.sock"), resolve);
        }),
    );
    const args = ["create", "--name", "only-once"];
    const refused = yield* run(args, { env: { REGENT_BUILD: "old", REGENT_TOKEN: "private" } });
    expect(refused.code).toBe(89);
    expect(lines).toEqual(["run/1 old create"]);
    const accepted = yield* run(args);
    expect(accepted.code).not.toBe(89);
    expect(accepted.stderr).toContain("disconnected");
    expect(lines).toHaveLength(3);
    expect(Buffer.from(lines[2]!, "hex").toString()).toContain("only-once");
  }).pipe(Effect.scoped),
);
