/**
 * A test run under a live Thread inherits its `REGENT_*` variables (#595). The setup file
 * (`test/setup.ts`) removes them before any test runs, so nothing a test's Daemon starts can
 * reach the Daemon those variables name.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A real socket records connections; real scripts try to make them.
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

/** Variables a live Thread's shell holds, as a worker's `vp test` inherits them. */
const LIVE_THREAD_ENV = (socket: string): Record<string, string> => ({
  REGENT_SOCKET: socket,
  REGENT_THREAD: "00000000-0000-0000-0000-000000000000",
  REGENT_TOKEN: "a".repeat(64),
});

/** Sets `vars` on this process's env, and returns what removes them again. */
const setEnv = (vars: Record<string, string>) => {
  Object.assign(process.env, vars);
  return () => {
    for (const name of Object.keys(vars)) delete process.env[name];
  };
};

const inherit = (socket: string) =>
  Effect.acquireRelease(
    Effect.sync(() => setEnv(LIVE_THREAD_ENV(socket))),
    (unset) => Effect.sync(unset),
  );

describe("the test setup", () => {
  // First in the file: the tests below scrub this process's env themselves.
  it("removes a live Thread's REGENT_* variables before any test runs, and keeps the run's", () => {
    expect(
      Object.keys(process.env).filter(
        (name) => name.startsWith("REGENT_") && !/^REGENT_(TEST_|LIVE)/.test(name),
      ),
    ).toEqual([]);
    // `vite.config.ts` sets it, and the Daemons a test starts stop with the runner by it (#371).
    expect(process.env["REGENT_TEST_RUNNER_PID"]).toMatch(/^\d+$/);
  });

  it("keeps the variables that configure the test run", () => {
    const env: NodeJS.ProcessEnv = {
      REGENT_LIVE: "1",
      REGENT_LIVE_CODEX_WORKSPACE: "/w",
      REGENT_TEST_BIN: "/b",
      REGENT_STATE_DIR: "/s",
      REGENT_BUILD: "x",
      PATH: "/bin",
    };
    scrubRegentEnv(env);
    expect(env).toEqual({
      REGENT_LIVE: "1",
      REGENT_LIVE_CODEX_WORKSPACE: "/w",
      REGENT_TEST_BIN: "/b",
      PATH: "/bin",
    });
  });

  it.effect(
    "keeps a live Thread's REGENT_SOCKET from a workspace command and a hook a test Daemon runs",
    () =>
      Effect.gen(function* () {
        const live = yield* recordingSocket;
        yield* inherit(live.path);
        scrubRegentEnv();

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

        const started = yield* fixture.dispatch("thread.delegate", {
          project: "alpha",
          task: "Work in your own checkout.",
          isolation: "isolated",
        });
        expect("thread" in started).toBe(true);
        if (!("thread" in started)) return;
        expect(yield* fixture.regent.settled(started.thread.id)).toMatchObject({ state: "ready" });
        // The hook's process runs inside the hook run's effect, so the drain waits for it to exit.
        yield* fixture.drain();

        const seen = (log: string) => JSON.parse(NodeFS.readFileSync(log, "utf8")) as string[];
        for (const log of [createLog, hookLog]) {
          expect(seen(log)).not.toContain("REGENT_SOCKET");
          expect(seen(log)).not.toContain("REGENT_THREAD");
          expect(seen(log)).not.toContain("REGENT_TOKEN");
        }
        expect(live.connections()).toBe(0);
      }).pipe(Effect.scoped),
  );
});
