/**
 * Like Worktrunk's background post-switch commands (00913fa6, src/commands/run_pipeline.rs),
 * these run in order, outside rendering. Like Layouts (ADR-0013), they take an argv and a JSON
 * request. Only the local TUI knows the pane to restore and how long Chat stays open.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs short-lived user commands from React, outside the Daemon and its Effect runtime.
import * as NodeChildProcess from "node:child_process";
import type { TuiSettings } from "../config/Config.ts";
import { paneEnv } from "../env.ts";
import { NO_PROJECT } from "../threads/vocabulary.ts";
import type { FleetThread } from "./fleetModel.ts";

export interface ChatLifecycle {
  /** Returns the matching leave, safe to call twice or after a different Chat opened. */
  readonly enter: (
    settings: TuiSettings,
    thread: Pick<FleetThread, "id" | "name" | "project">,
    onError: (message: string) => void,
  ) => () => void;
  /** On TUI exit, leave any open Chat and wait for the last command. */
  readonly drain: () => Promise<void>;
}

const run = (argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv, input: string) =>
  new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      argv[0]!,
      argv.slice(1),
      { env, timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 4_096 },
      (error, stdout) => {
        if (error === null) return resolve(stdout.trim());
        reject(error);
      },
    );
    child.stdin?.on("error", () => {}).end(input);
  });

export const makeChatLifecycle = (
  origin: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ChatLifecycle => {
  const local = {
    ...paneEnv(env),
    REX_BLOCK: origin,
    HOME: env.HOME,
    PATH: env.PATH,
    TMPDIR: env.TMPDIR,
    LANG: env.LANG,
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: env.XDG_STATE_HOME,
    XDG_DATA_HOME: env.XDG_DATA_HOME,
    REGENT_CONFIG_DIR: env.REGENT_CONFIG_DIR,
    REGENT_STATE_DIR: env.REGENT_STATE_DIR,
    REGENT_TEST_RUNNER_PID: env.REGENT_TEST_RUNNER_PID,
  };
  let active: (() => void) | undefined;
  let pending = Promise.resolve();
  let queued = 0;
  return {
    enter: ({ chatEnter, chatLeave }, { id, name, project }, onError) => {
      active?.();
      if (!chatEnter && !chatLeave) return () => {};
      // Reserve space for leave. Key repeats must not queue an unbounded series of slow commands.
      if (queued >= 4) {
        onError("Chat commands are still busy. Skipped this pair.");
        return () => {};
      }
      queued++;
      const request = {
        version: 1,
        origin: origin === undefined ? null : { block: origin },
        thread: { id, name },
        project: project === NO_PROJECT ? null : { name: project },
      };
      let state: string | null = null;
      const enqueue = (event: "enter" | "leave", command: ReadonlyArray<string> | undefined) => {
        pending = pending.then(async () => {
          try {
            if (command === undefined) return;
            const input = JSON.stringify({ ...request, event, state }) + "\n";
            const output = await run(command, local, input);
            if (event === "enter" && output !== "") state = output;
          } catch {
            // Command output and argv can hold secrets or terminal controls.
            onError(`Chat command tui.chat_${event} failed.`);
          } finally {
            if (event === "leave") queued--;
          }
        });
      };
      enqueue("enter", chatEnter);
      const leave = () => {
        if (active !== leave) return;
        active = undefined;
        enqueue("leave", chatLeave);
      };
      active = leave;
      return leave;
    },
    drain: () => {
      active?.();
      return pending;
    },
  };
};
