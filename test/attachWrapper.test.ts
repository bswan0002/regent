/**
 * The real attached-run wrapper process (ticket #9), run with the command line the Layout was
 * given, against an in-process Daemon. Its TUI is a small Node script that records its env and
 * exits.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the wrapper as a real child process and reads what its TUI recorded.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { setupAttach } from "./attachFixture.ts";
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
      const launchFile = request.argv[2]!;
      expect(NodeFS.statSync(launchFile).mode & 0o777).toBe(0o600);

      // The env of the pane the Layout opened: its own REX_*, and a tmux pane as a Layout script
      // in tmux would give. The Claude host-session variable is not the TUI's.
      const blockEnv = {
        ...process.env,
        REX_BLOCK: "block:own",
        REX_SERVER: "unix:///own.sock",
        TMUX_PANE: "%9",
        CLAUDECODE: "1",
      };
      expect(yield* run(request.argv, request.cwd, blockEnv)).toBe(3);
      // The launch file is single-use.
      expect(NodeFS.existsSync(launchFile)).toBe(false);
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
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.mode === "headless",
      );
      expect(detail.lease).toBeNull();
    }).pipe(Effect.scoped),
  );
});
