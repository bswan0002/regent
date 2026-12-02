/**
 * The Hook runner port: runs one Hook command with its payload as JSON on stdin, in its cwd, and
 * reports whether it succeeded. Tests swap in a fake that records each run and can play the
 * Hook's `regent` calls with its credential.
 *
 * Follows Claude Code's hooks (JSON on stdin, a timeout per hook) and Worktrunk's background
 * `post-` hooks. Deviation from Worktrunk, which logs a background hook's output to a file: regent
 * keeps only the end of stderr, for the Attention item a failure raises.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs one short-lived child with stdin input; the Effect platform spawner adds nothing here.
import * as NodeChildProcess from "node:child_process";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface HookRun {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  /** The whole env, the run's credential included. */
  readonly env: Readonly<Record<string, string>>;
  /** The payload, as one line of JSON. */
  readonly input: string;
  readonly timeoutMs: number;
}

export type HookOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** What went wrong: the exit code or signal, or the timeout, and the end of stderr. */
      readonly detail: string;
    };

export type HookRunner = (run: HookRun) => Effect.Effect<HookOutcome>;

const STDERR_TAIL_CHARS = 500;

/**
 * Spawns the command in its own process group, so a timeout or a Daemon stop kills what it
 * started too. Only the pid it spawned is signalled.
 */
export const processHookRunner: HookRunner = (run) =>
  Effect.suspend(() => {
    let stderr = "";
    const tail = () => {
      const text = stderr.trim();
      return text === "" ? "" : `: ${text}`;
    };
    const [command, ...args] = run.argv;
    const spawned = Effect.callback<HookOutcome>((resume) => {
      if (command === undefined) {
        resume(Effect.succeed({ ok: false, detail: "the command is empty" }));
        return;
      }
      const child = NodeChildProcess.spawn(command, args, {
        cwd: run.cwd,
        env: run.env,
        stdio: ["pipe", "ignore", "pipe"],
        detached: true,
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        stderr = (stderr + text).slice(-STDERR_TAIL_CHARS);
      });
      child.stdin.on("error", () => {});
      child.once("error", (error) =>
        resume(Effect.succeed({ ok: false, detail: `${command}: ${error.message}` })),
      );
      child.once("exit", (code, signal) => {
        if (code === 0) return resume(Effect.succeed({ ok: true }));
        const how = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`;
        resume(Effect.succeed({ ok: false, detail: `${command} ${how}${tail()}` }));
      });
      child.stdin.end(run.input);
      return Effect.sync(() => {
        if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      });
    });
    return spawned.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(run.timeoutMs),
        orElse: () =>
          Effect.succeed<HookOutcome>({
            ok: false,
            detail: `${command} ran past its ${run.timeoutMs / 1000} s timeout and was killed${tail()}`,
          }),
      }),
    );
  });
