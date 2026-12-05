/**
 * A test run under a live Thread inherits its `REGENT_*` variables (#595). The setup file
 * removes them before any test runs, so nothing a test's Daemon starts can reach the Daemon they
 * name. The first test starts a second run, of the inner test only, with a live Thread's
 * variables in its env and a recording socket as its `REGENT_SOCKET`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A real socket records connections; a real test run and real scripts try to make them.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { processHookRunner } from "../src/hooks/HookRunner.ts";
import { setupDelegate } from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";
import { scrubRegentEnv } from "./testEnv.ts";

/** A socket that plays a live Daemon and counts who connects to it. */
const recordingSocket = Effect.gen(function* () {
  const path = NodePath.join(yield* tempStateDir, "live.sock");
  let connections = 0;
  const server = NodeNet.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(path, () => resume(Effect.void));
    }),
    () => Effect.sync(() => server.close()),
  );
  return { path, connections: () => connections };
});

/**
 * A script that writes the `REGENT_*` variables it got to `<argv[2]>`, then, as an adapter does,
 * connects to `REGENT_SOCKET` if it has one, and exits once the connection is made or refused.
 */
const PROBE = `
import * as fs from "node:fs";
import * as net from "node:net";
const seen = Object.keys(process.env).filter((name) => name.startsWith("REGENT_")).sort();
fs.writeFileSync(process.argv[2], JSON.stringify(seen));
const socket = process.env.REGENT_SOCKET;
if (socket) {
  const connection = net.connect(socket);
  connection.on("connect", () => connection.end());
  connection.on("error", () => {});
}
`;

/** Set only in the run the first test starts, which runs the inner test alone. */
const INNER = process.env["REGENT_TEST_ENV_INNER"] === "1";
/** This worker's env as the setup file left it, before any test changed it. */
const STARTING_ENV = { ...process.env };
const INNER_NAME = "inner run";

const VP = NodePath.resolve(import.meta.dirname, "../node_modules/.bin/vp");

/** Runs this file's inner test in a run of its own, with `env` added to this process's. */
const innerRun = (env: Record<string, string>) =>
  Effect.callback<{ code: number | null; output: string }>((resume) => {
    const child = NodeChildProcess.spawn(
      VP,
      ["test", "run", NodePath.relative(process.cwd(), import.meta.filename), "-t", INNER_NAME],
      {
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
          ),
          ...env,
          REGENT_TEST_ENV_INNER: "1",
          // CI forces color; the summary line is read as plain text.
          NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (output += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (output += text));
    child.once("close", (code) => resume(Effect.succeed({ code, output })));
  });

describe.skipIf(INNER)("the test setup", () => {
  it.effect(
    "keeps a live Thread's REGENT_SOCKET from a workspace command and a hook a test Daemon runs",
    () =>
      Effect.gen(function* () {
        const live = yield* recordingSocket;
        const run = yield* innerRun({
          REGENT_SOCKET: live.path,
          REGENT_THREAD: "00000000-0000-0000-0000-000000000000",
          REGENT_TOKEN: "a".repeat(64),
        });
        expect(live.connections()).toBe(0);
        expect(run.output).toMatch(/Tests {2}1 passed/);
        expect(run.code).toBe(0);
      }).pipe(Effect.scoped),
  );

  it("keeps only the variables that configure the test run", () => {
    const env: NodeJS.ProcessEnv = {
      REGENT_LIVE: "1",
      REGENT_LIVE_CODEX_WORKSPACE: "/w",
      REGENT_TEST_BIN: "/b",
      REGENT_TEST_RUNNER_PID: "1",
      REGENT_TEST_TOKEN: "t",
      REGENT_STATE_DIR: "/s",
      PATH: "/bin",
    };
    scrubRegentEnv(env);
    expect(env).toEqual({
      REGENT_LIVE: "1",
      REGENT_LIVE_CODEX_WORKSPACE: "/w",
      REGENT_TEST_BIN: "/b",
      REGENT_TEST_RUNNER_PID: "1",
      PATH: "/bin",
    });
  });
});

describe.runIf(INNER)("the test setup, in a run started with a live Thread's variables", () => {
  it.effect(`${INNER_NAME}: starts with no REGENT_* variable but the run's`, () =>
    Effect.gen(function* () {
      const bin = yield* tempStateDir;
      const probe = NodePath.join(bin, "probe.mjs");
      NodeFS.writeFileSync(probe, PROBE);
      const node = JSON.stringify(process.execPath);
      const createLog = NodePath.join(bin, "create.json");
      const hookLog = NodePath.join(bin, "hook.json");
      const create = NodePath.join(bin, "create.sh");
      NodeFS.writeFileSync(
        create,
        [
          `${node} "${probe}" "${createLog}"`,
          'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
          'echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
        ].join("\n"),
      );
      const fixture = yield* setupDelegate({
        git: true,
        project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "true"\n`,
        config: `[hooks.post-create]\nprobe = [${node}, ${JSON.stringify(probe)}, ${JSON.stringify(hookLog)}]\n`,
        hookRunner: processHookRunner,
      });

      const started = yield* fixture.world.dispatch("thread.delegate", {
        project: "alpha",
        task: "Work in your own checkout.",
        isolation: "isolated",
      });
      expect("thread" in started).toBe(true);
      if (!("thread" in started)) return;
      expect(yield* fixture.regent.settled(started.thread.id)).toMatchObject({ state: "ready" });
      // The hook's process runs inside the hook run's effect, so the drain waits for it to exit.
      yield* fixture.world.drain();

      const seen = (log: string) => JSON.parse(NodeFS.readFileSync(log, "utf8")) as string[];
      for (const log of [createLog, hookLog]) {
        expect(seen(log)).not.toContain("REGENT_SOCKET");
        expect(seen(log)).not.toContain("REGENT_THREAD");
        expect(seen(log)).not.toContain("REGENT_TOKEN");
      }
      expect(STARTING_ENV["REGENT_SOCKET"]).toBeUndefined();
      expect(STARTING_ENV["REGENT_THREAD"]).toBeUndefined();
      expect(STARTING_ENV["REGENT_TOKEN"]).toBeUndefined();
      expect(STARTING_ENV["REGENT_TEST_RUNNER_PID"]).toMatch(/^\d+$/);
    }).pipe(Effect.scoped),
  );
});
