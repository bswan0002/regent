/**
 * The CLI's test adapter: runs `regent <args>` in-process against a world's daemon, as
 * `bin/regent.ts` runs it against the real process, and returns what a user would see. Prior art:
 * t3code's `apps/server/src/cli/doctor.test.ts`, `Command.runWith` with `TestConsole`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- regentInProcess serves a script's `regent` calls over a Unix socket.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import * as CliHost from "../src/cli/CliHost.ts";
import { runBuiltin } from "../src/cli/main.ts";
import type { DaemonLauncher } from "../src/client/ensureDaemon.ts";
import type { ShellEnv } from "../src/cli/shellIdentity.ts";

export interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliOptions {
  /**
   * The shell's whole environment, beside `REGENT_STATE_DIR`, which names the world's. Nothing
   * comes from this process's, so the shell is the user's unless it sets an agent's or a hook's variables.
   */
  readonly env?: ShellEnv;
  /** Defaults to the world's root, which is in no project. */
  readonly cwd?: string;
  /** What the CLI reads on stdin, in full. Defaults to nothing: stdin is empty. */
  readonly stdin?: string;
  /** Succeeds when stdout closes (`CliHost.stdoutClosed`). Defaults to never. */
  readonly stdoutClosed?: Effect.Effect<void>;
  /**
   * A terminal on stdin and stdout, which a command may ask questions on. Without one, stdin and
   * stdout are not a terminal, and a command that asks anything dies.
   */
  readonly terminal?: Terminal.Terminal;
  /** Rex as the CLI asks it. Defaults to one that has every block open. */
  readonly rex?: CliHost.CliHostShape["rex"];
}

const noTerminal = (what: string) =>
  Effect.die(new Error(`The command used the terminal (${what}), but stdin is not one.`));

/** Not a terminal: a command must not ask anything. */
const NO_TERMINAL = Terminal.make({
  columns: Effect.succeed(80),
  rows: Effect.succeed(24),
  size: noTerminal("size"),
  readInput: noTerminal("readInput"),
  readLine: noTerminal("readLine"),
  display: () => noTerminal("display"),
});

/** Never the real Rex, which knows none of a test's blocks, and new enough. */
const EVERY_BLOCK_OPEN: CliHost.CliHostShape["rex"] = {
  blockOpen: () => Effect.succeed(true),
  supported: Effect.void,
};

/** One line a command printed, and where. */
export interface PrintedLine {
  readonly to: "stdout" | "stderr";
  readonly text: string;
}

/** The console `run` gives a command, also handing each line to `onLine` as it prints. */
const tapped = (console: Console.Console, onLine: (line: PrintedLine) => void): Console.Console =>
  Object.assign(Object.create(console) as Console.Console, {
    log: (...args: ReadonlyArray<unknown>) => {
      console.log(...args);
      onLine({ to: "stdout", text: args.map(String).join(" ") });
    },
    error: (...args: ReadonlyArray<unknown>) => {
      console.error(...args);
      onLine({ to: "stderr", text: args.map(String).join(" ") });
    },
  });

/** Console lines as a stream would hold them, each ending in a newline. */
const text = (lines: ReadonlyArray<unknown>) => lines.map((line) => `${String(line)}\n`).join("");

/** A successful `--json` run's output, read as JSON. */
const parsedOutput = (args: ReadonlyArray<string>, result: CliRun) => {
  if (result.code !== 0 || result.stderr !== "") {
    throw new Error(`regent ${args.join(" ")} --json exited ${result.code}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
};

/**
 * The CLI against `world`'s running daemon. `starts` lists each state directory a command asked
 * to start a daemon in: the launcher only records it, and that start fails.
 */
export const makeCli = (world: { readonly root: string; readonly stateDir: string }) => {
  const starts: Array<string> = [];
  const launcher: DaemonLauncher = {
    spawn: (paths) =>
      Effect.sync(() => {
        starts.push(paths.stateDir);
        return { pid: undefined, code: 1 };
      }),
    stop: () => Effect.die(new Error("The test CLI never stops its world's daemon.")),
  };

  const run = (
    args: ReadonlyArray<string>,
    options: CliOptions = {},
    onLine?: (line: PrintedLine) => void,
  ) =>
    Effect.gen(function* () {
      // Its own, not `TestConsole.layer`, whose memoized instance every run would share.
      const console = yield* TestConsole.make;
      const code = yield* runBuiltin(args).pipe(
        Effect.provideService(
          CliHost.CliHost,
          CliHost.make({
            env: { ...options.env, REGENT_STATE_DIR: world.stateDir },
            cwd: options.cwd ?? world.root,
            launcher,
            interactive: options.terminal !== undefined,
            ...(options.stdoutClosed === undefined ? {} : { stdoutClosed: options.stdoutClosed }),
            rex: options.rex ?? EVERY_BLOCK_OPEN,
          }),
        ),
        Effect.provideService(Terminal.Terminal, options.terminal ?? NO_TERMINAL),
        Effect.provideService(
          Console.Console,
          onLine === undefined ? console : tapped(console, onLine),
        ),
        // Never this process's own stdin, which a test runner may hold open.
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            Stdio.layerTest({
              stdin: Stream.make(new TextEncoder().encode(options.stdin ?? "")),
            }),
          ),
        ),
      );
      return {
        code,
        stdout: text(yield* console.logLines),
        stderr: text(yield* console.errorLines),
      } satisfies CliRun;
    });

  /** `regent <args> --json`, which must succeed with nothing on stderr: its parsed stdout. */
  const json = (args: ReadonlyArray<string>, options?: CliOptions) =>
    Effect.map(run([...args, "--json"], options), (result) => parsedOutput(args, result));

  /**
   * Starts `regent <args>` in the background, for a command that blocks, such as `regent wait`.
   * `next` takes each line as the command prints it; `result` waits for it to exit.
   */
  const start = (args: ReadonlyArray<string>, options?: CliOptions) =>
    Effect.gen(function* () {
      const lines = yield* Queue.unbounded<PrintedLine>();
      const fiber = yield* Effect.forkScoped(
        run(args, options, (line) => Queue.offerUnsafe(lines, line)),
      );
      return { next: Queue.take(lines), result: Fiber.join(fiber) };
    });

  return { run, json, start, starts };
};

/** What a `regentInProcess` client sends: its call, as the CLI would read it from its process. */
interface BridgedCall {
  readonly argv: ReadonlyArray<string>;
  readonly env: ShellEnv;
  readonly cwd: string;
}

const shellQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const BRIDGE_CLIENT = (socketPath: string) => `import * as NodeNet from "node:net";
const socket = NodeNet.connect(${JSON.stringify(socketPath)});
let reply = "";
socket.setEncoding("utf8").on("data", (chunk) => (reply += chunk));
socket.on("end", () => {
  const { code, stdout, stderr } = JSON.parse(reply);
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
});
socket.end(JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
`;

/**
 * Puts a `regent` in `dir` that runs each call in this process, through `cli`, with the caller's
 * argv, environment and cwd: for scripts that call `regent` back, such as hooks. Each call starts
 * a small Node client, not the CLI, which takes about a second to start (#294).
 */
export const regentInProcess = (cli: ReturnType<typeof makeCli>, dir: string) =>
  Effect.gen(function* () {
    const runPromise = yield* FiberSet.makeRuntimePromise();
    const socketPath = NodePath.join(dir, "regent.sock");
    const sockets = new Set<NodeNet.Socket>();
    const failed = (error: unknown) =>
      JSON.stringify({ code: 1, stdout: "", stderr: `${String(error)}\n` });
    const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      // A caller killed mid-call resets its socket: the reply has no one to go to.
      socket.on("error", () => {});
      let request = "";
      socket.setEncoding("utf8").on("data", (chunk: string) => (request += chunk));
      socket.on("end", () => {
        let call: BridgedCall;
        try {
          call = JSON.parse(request) as BridgedCall;
        } catch (error) {
          socket.end(failed(error));
          return;
        }
        runPromise(cli.run(call.argv, { env: call.env, cwd: call.cwd })).then(
          (result) => socket.end(JSON.stringify(result)),
          (error: unknown) => socket.end(failed(error)),
        );
      });
    });
    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        server.once("error", (error) => resume(Effect.die(error)));
        server.listen(socketPath, () => resume(Effect.void));
      }),
      () =>
        Effect.callback<void>((resume) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resume(Effect.void));
        }),
    );
    const client = NodePath.join(dir, "regent-client.mjs");
    NodeFS.writeFileSync(client, BRIDGE_CLIENT(socketPath));
    NodeFS.writeFileSync(
      NodePath.join(dir, "regent"),
      `#!/bin/sh\nexec ${shellQuoted(process.execPath)} ${shellQuoted(client)} "$@"\n`,
      { mode: 0o755 },
    );
  });
