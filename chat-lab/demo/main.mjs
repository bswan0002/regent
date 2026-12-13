// A scoped in-process Daemon. As in t3code apps/server/src/cli/doctor.test.ts,
// give it a fresh HOME and a clean environment before loading any Regent code.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUtil from "node:util";
import { fixture } from "./world.mjs";

const { positionals, values } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    serve: { type: "boolean" },
    rapid: { type: "boolean" },
    check: { type: "boolean" },
    rows: { type: "string", default: "10000" },
  },
});
const rows = Number(values.rows);
if (positionals.length !== 1 || !Number.isSafeInteger(rows) || rows < 4 || rows > 100000)
  throw new Error(
    "Run node chat-lab/demo/main.mjs <product-checkout> [--rows 10000] [--serve | --check]",
  );
if (!values.check && !values.serve && !(process.stdin.isTTY && process.stdout.isTTY))
  throw new Error("The interactive demo needs a terminal. For PTY tests use --serve.");
const checkout = NodeFS.realpathSync(positionals[0]);
const fromProduct = NodeModule.createRequire(NodePath.join(checkout, "package.json"));
const effect = fromProduct.resolve("effect/Effect");
const world = fromProduct.resolve("./test/world.ts");
fromProduct.resolve("./src/chat/operations.ts");
const home = NodeFS.realpathSync(NodeFS.mkdtempSync("/tmp/regent-demo-"));
const env = {
  HOME: home,
  TMPDIR: home + "/tmp",
  REGENT_CONFIG_DIR: home + "/config",
  REGENT_STATE_DIR: home + "/state",
  REGENT_BUILD: "0.0.0-local",
  PATH: home + "/bin",
  LANG: "en_US.UTF-8",
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
};
const cwd = home + "/orchard";
const argv = [
  process.execPath,
  "--no-warnings=ExperimentalWarning",
  NodePath.join(import.meta.dirname, "tui.mjs"),
  checkout,
];
const report = (data) => process.stdout.write(JSON.stringify(data) + "\n");
let child;
let stopping = false;
let input;
const stop = () => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  stopping = true;
  input?.close();
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);

try {
  NodeFS.mkdirSync(env.TMPDIR);
  NodeFS.mkdirSync(env.PATH);
  // findRex falls back to the application bundle. A failing stub takes precedence.
  for (const name of ["rex", "git", "gh"]) {
    NodeFS.writeFileSync(NodePath.join(env.PATH, name), "#!/bin/sh\nexit 127\n", { mode: 0o700 });
  }
  NodeFS.mkdirSync(cwd);
  process.chdir(cwd);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  const [Effect, { makeWorld }, { looseCommand }] = await Promise.all([
    import(effect),
    import(world),
    import(fromProduct.resolve("./test/harness.ts")),
  ]);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const demo = yield* fixture({
          makeWorld,
          Effect,
          home,
          cwd,
          rows,
          looseCommand,
          rapid: values.rapid,
        });
        if (stopping) return;
        if (values.check) {
          const [{ check }, Stream, { causeIdOf }] = yield* Effect.promise(() =>
            Promise.all([
              import("./check.mjs"),
              import(fromProduct.resolve("effect/Stream")),
              import(fromProduct.resolve("./src/attention/attention.ts")),
            ]),
          );
          const result = yield* check(Effect, Stream, causeIdOf, demo, rows).pipe(
            Effect.timeout("15 seconds"),
          );
          report(result);
          return;
        }
        if (!values.serve) {
          child = NodeChildProcess.spawn(argv[0], argv.slice(1), { env, cwd, stdio: "inherit" });
          const [code] = yield* Effect.promise(() => NodeEvents.once(child, "exit"));
          process.exitCode = code ?? 1;
          return;
        }
        input = NodeReadline.createInterface({ input: process.stdin, terminal: false });
        const lines = input[Symbol.asyncIterator]();
        report({ event: "ready", pid: process.pid, argv, env, cwd, rows });
        try {
          while (true) {
            const next = yield* Effect.promise(() => lines.next());
            const command = next?.value?.trim();
            if (stopping || !command || command === "quit") break;
            const result = yield* Effect.result(demo.run(command));
            report(
              result._tag === "Success"
                ? { event: command, ...result.success }
                : { event: command, error: result.failure.message },
            );
          }
        } finally {
          input.close();
          process.stdin.pause();
        }
      }),
    ),
  );
} finally {
  process.chdir("/");
  NodeFS.rmSync(home, { recursive: true, force: true });
}
