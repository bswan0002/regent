/** Daemon-side host for the same Command.runWith as binMain. No process-global
 * shell state changes, even with several clients in this worker at once. */
// @effect-diagnostics nodeBuiltinImport:off -- Node Worker and its per-invocation message port.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as CliHost from "./CliHost.ts";
import { jsonLine } from "./output.ts";
import { runBuiltin } from "./main.ts";

const stateDir: string = NodeWorkerThreads.workerData;

/** One-byte channel and a big-endian byte count, or an exit code for X. */
const frame = (kind: "I" | "O" | "E" | "S" | "X", text = "", code = 0) => {
  const size = Buffer.byteLength(text);
  const data = Buffer.allocUnsafe(5 + size);
  data.write(kind);
  data.writeUInt32BE(kind === "X" ? code : size, 1);
  data.write(text, 5);
  return data;
};

const request = (line: string, command: string) => {
  const [cwd, count, ...fields] = Buffer.from(line, "hex").toString().split("\0");
  const n = Number(count);
  if (
    !cwd ||
    !NodePath.isAbsolute(cwd) ||
    !Number.isSafeInteger(n) ||
    n < 1 ||
    n > fields.length ||
    fields[0] !== command ||
    (fields.length - n) % 2 !== 0
  )
    return;
  const argv = fields.slice(0, n);
  if (argv.some((arg) => /^--(?:no-)?here(?:=|$)/.test(arg))) return;
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (let i = n; i < fields.length; i += 2) env[fields[i]!] = fields[i + 1]!;
  // Never let a client instruct its server to connect to a different state directory.
  env.REGENT_STATE_DIR = stateDir;
  for (const name of ["REGENT_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
    if (env[name] !== undefined) env[name] = NodePath.resolve(cwd, env[name]);
  }
  return { argv, env, cwd };
};

const run = Effect.fn("cli.worker.run")(function* (
  port: NodeWorkerThreads.MessagePort,
  command: string,
  line: string,
) {
  const input = request(line, command);
  if (!input) return 1;
  const { argv, env, cwd } = input;
  const stdin = Stream.unfold(undefined, () =>
    Effect.callback<readonly [Uint8Array, undefined] | undefined>((resume) => {
      const chunk = (data: string) => {
        if (data === "i") resume(Effect.undefined);
        else if (data.startsWith("i"))
          resume(Effect.succeed([Buffer.from(data.slice(1), "hex"), undefined]));
        else resume(Effect.die("Invalid command input"));
      };
      port.once("message", chunk);
      port.postMessage(frame("I"));
      return Effect.sync(() => {
        port.off("message", chunk);
      });
    }),
  );
  const output =
    (kind: "O" | "E") =>
    (...args: ReadonlyArray<unknown>) =>
      port.postMessage(frame(kind, NodeUtil.format(...args) + "\n"));
  const writeLine: NonNullable<CliHost.CliHostShape["writeLine"]> = (line, state) =>
    Effect.callback<void>((resume) => {
      const written = () => resume(Effect.void);
      port.once("message", written);
      const checkpoint = state === undefined ? "" : jsonLine(state);
      port.postMessage(frame("S", checkpoint + "\0" + (line === undefined ? "" : line + "\n")));
      return Effect.sync(() => {
        port.off("message", written);
      });
    });
  const console = yield* Console.Console;
  return yield* runBuiltin(argv).pipe(
    Effect.provideService(
      CliHost.CliHost,
      CliHost.make({
        env,
        cwd,
        ...(["wait", "list", "peek"].includes(command) ? { writeLine } : {}),
        launcher: {
          spawn: () => Effect.die("The command's Daemon is no longer listening"),
          stop: () => Effect.die("A hosted command cannot stop its Daemon"),
        },
      }),
    ),
    Effect.provideService(Console.Console, {
      ...console,
      log: output("O"),
      error: output("E"),
    }),
    Effect.updateService(Stdio.Stdio, (stdio) => ({ ...stdio, stdin })),
    Effect.provide(NodeServices.layer),
  );
});

NodeWorkerThreads.parentPort!.on(
  "message",
  ({ port, command }: { port: NodeWorkerThreads.MessagePort; command: string }) => {
    const abort = new AbortController();
    port.once("close", () => abort.abort());
    // Accept only once the worker is loaded. Before this byte it is safe
    // for the shell to fall back to the standalone CLI.
    port.postMessage(Buffer.from("R"));
    port.once("message", (line: string) => {
      void Effect.runPromiseExit(run(port, command, line), { signal: abort.signal }).then(
        (exit) => {
          if (abort.signal.aborted) return;
          if (exit._tag === "Failure")
            port.postMessage(frame("E", Cause.pretty(exit.cause) + "\n"));
          port.postMessage(frame("X", "", exit._tag === "Success" ? exit.value : 1));
          port.close();
        },
      );
    });
  },
);
