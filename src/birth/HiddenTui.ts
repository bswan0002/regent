/**
 * The hidden-TUI port: runs a Harness TUI in a detached Rex session that Ben never sees, for a
 * Claude Thread's birth (#11). Tests swap in a fake that plays the TUI and the Rex screen.
 *
 * The Rex implementation follows the turn spike's `bin/hidden` (`~/Dev/relay/turn-spike`,
 * findings section C): `rex new` with a cwd and a command, `rex capture --trim` for the screen,
 * `rex send` then `rex send-key Enter` to type, and `rex kill` to close. Additions:
 * - The command runs under `env -i` with the launch's env, so the TUI gets exactly the env regent
 *   chose, whatever environment the Rex server has. The exception is the `REX_*` that Rex set for
 *   the new block: `BLOCK_ENV_SCRIPT` carries them past `env -i`, so the TUI gets its own block's
 *   identity, never the Daemon's starting pane's (#66; `src/env.ts` scrubs that from the launch).
 * - A gate: the wrapper shell writes its pid, then waits until regent opens the gate before it
 *   `exec`s the TUI (same pid). regent records the Lease with that pid first, so the TUI's first
 *   hook already finds its Lease (amendment 4 of #1).
 * t3code has no counterpart: it never runs a provider TUI (prior-art comment on #1).
 */
// @effect-diagnostics nodeBuiltinImport:off -- The gate files and the transcript are plain files, and Rex is driven through its CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { REX_BLOCK_VARIABLES } from "../env.ts";
import { isSameProcess, processStart } from "../headless/processIdentity.ts";

export class HiddenTuiError extends Schema.TaggedError<HiddenTuiError>()("HiddenTuiError", {
  operation: Schema.String,
  detail: Schema.String,
  /** No terminal could be opened at all: Rex is missing or its server is unreachable. */
  unavailable: Schema.optionalKey(Schema.Boolean),
}) {
  override get message(): string {
    return `The hidden TUI failed to ${this.operation}: ${this.detail}`;
  }
}

export interface HiddenTuiSpec {
  /** The Rex session's label. */
  readonly label: string;
  readonly cwd: string;
  /** The TUI's command line, its executable first. */
  readonly argv: ReadonlyArray<string>;
  /** The TUI's whole environment. */
  readonly env: Readonly<Record<string, string>>;
  /** The session transcript, where Claude writes the turn's `turn_duration` row. */
  readonly transcriptPath: string;
}

export interface HiddenTuiSession {
  readonly pid: number;
  /** With the pid, identifies the process for the Lease. See `processIdentity.ts`. */
  readonly processStart: string;
  /** Lets the TUI start. Until then it waits, so its Lease can be recorded first. */
  readonly begin: Effect.Effect<void, HiddenTuiError>;
  /** The terminal's screen as text. */
  readonly screen: Effect.Effect<string, HiddenTuiError>;
  /** Types `text` and presses Enter. */
  readonly submit: (text: string) => Effect.Effect<void, HiddenTuiError>;
  /**
   * Resolves once the transcript holds a `turn_duration` row, or after a bounded wait without
   * one: closing before it loses the end of the turn (turn spike, C1b).
   */
  readonly turnSettled: Effect.Effect<void>;
  /** Resolves when the TUI process has exited. */
  readonly exited: Effect.Effect<void>;
  /** Whether the TUI process is still running. */
  readonly running: Effect.Effect<boolean>;
}

export interface HiddenTui {
  /**
   * Opens the Rex session. Closing the scope kills it and waits, bounded, for the TUI process to
   * be gone; `running` tells whether it is, before a Lease is released.
   */
  readonly launch: (
    spec: HiddenTuiSpec,
  ) => Effect.Effect<HiddenTuiSession, HiddenTuiError, Scope.Scope>;
}

/**
 * Writes the shell's pid, waits for the gate file, then becomes the TUI. `$1` pid file, `$2`
 * gate file; the rest is the TUI's argv.
 */
/**
 * Runs `env -i "$@"` with the block's own `REX_*` first, so the launch env's pairs in `"$@"` come
 * after them. `${NAME+"NAME=$NAME"}` adds nothing for an unset variable.
 */
const BLOCK_ENV_SCRIPT = `exec /usr/bin/env -i ${REX_BLOCK_VARIABLES.map(
  (name) => `\${${name}+"${name}=$${name}"}`,
).join(" ")} "$@"`;

const GATE_SCRIPT = [
  'printf "%s\\n" "$$" > "$1.tmp" && mv "$1.tmp" "$1" || exit 125',
  'while [ ! -e "$2" ]; do sleep 0.05; done',
  "shift 2",
  'exec "$@"',
].join("\n");

const POLL = Duration.millis(50);
const PID_TIMEOUT = Duration.seconds(15);
const TURN_DURATION_TIMEOUT = Duration.seconds(10);
const EXIT_AFTER_KILL = Duration.seconds(5);
/** The spike waited this long between typing and pressing Enter. */
const SUBMIT_PAUSE = Duration.millis(300);

export interface RexHiddenTuiOptions {
  /** The `rex` executable. Defaults to the one on PATH. */
  readonly rex?: string;
}

/**
 * Polls `check` with wall-clock sleeps until it holds or `timeout` passes. The TUI and the Rex
 * server run in real time, whatever clock the Daemon uses.
 */
const pollUntil = Effect.fn("HiddenTui.pollUntil")(
  function* (check: () => boolean, timeout: Duration.Duration) {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout);
    while (!check()) {
      if ((yield* Clock.currentTimeMillis) > deadline) return false;
      yield* Effect.sleep(POLL);
    }
    return true;
  },
  (effect) => wallClock(effect),
);

/** Runs `effect` on the real clock. */
function wallClock<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.provideService(effect, Clock.Clock, Clock.Clock.defaultValue());
}

const decodeCreated = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ session_id: Schema.String })),
);

export const makeRexHiddenTui = (options: RexHiddenTuiOptions = {}): HiddenTui => {
  const rexPath = options.rex ?? "rex";

  const rex = (operation: string, args: ReadonlyArray<string>) =>
    Effect.callback<string, HiddenTuiError>((resume) => {
      NodeChildProcess.execFile(
        rexPath,
        [...args],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error !== null) {
            resume(
              Effect.fail(
                new HiddenTuiError({
                  operation,
                  detail: `rex ${args[0]} failed: ${stderr.trim() || error.message}`,
                }),
              ),
            );
            return;
          }
          resume(Effect.succeed(stdout));
        },
      );
    });

  return {
    launch: Effect.fn("HiddenTui.launch")(function* (spec) {
      const gateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-birth-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(gateDir, { recursive: true, force: true })),
      );
      const pidFile = NodePath.join(gateDir, "pid");
      const gateFile = NodePath.join(gateDir, "go");
      const created = yield* rex("open a Rex session", [
        "new",
        spec.label,
        "--cwd",
        spec.cwd,
        "--json",
        "--",
        "/bin/sh",
        "-c",
        BLOCK_ENV_SCRIPT,
        "regent-birth-env",
        ...Object.entries(spec.env).map(([name, value]) => `${name}=${value}`),
        "/bin/sh",
        "-c",
        GATE_SCRIPT,
        "regent-birth",
        pidFile,
        gateFile,
        ...spec.argv,
      ]).pipe(Effect.mapError((error) => new HiddenTuiError({ ...error, unavailable: true })));
      const session = yield* decodeCreated(created).pipe(
        Effect.map((parsed) => parsed.session_id),
        Effect.mapError(
          () =>
            new HiddenTuiError({
              operation: "open a Rex session",
              detail: `rex new printed no session: ${created.trim()}`,
            }),
        ),
      );

      let pid: number | undefined;
      let started: string | undefined;
      const gone = () => pid === undefined || started === undefined || !isSameProcess(pid, started);
      // Kill the Rex session, then make sure the process is gone: the Lease is released after.
      // A Rex session ends when its command exits, so after a Daemon crash, killing the pid
      // (Headless recovery) closes the session too.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* rex("close the Rex session", ["kill", session]).pipe(Effect.ignore);
          if (yield* pollUntil(gone, EXIT_AFTER_KILL)) return;
          yield* Effect.sync(() => {
            try {
              process.kill(pid!, "SIGKILL");
            } catch {
              // Already gone.
            }
          });
          yield* pollUntil(gone, EXIT_AFTER_KILL);
        }),
      );

      const wrote = yield* pollUntil(() => NodeFS.existsSync(pidFile), PID_TIMEOUT);
      if (!wrote) {
        return yield* new HiddenTuiError({
          operation: "start",
          detail: "the Rex session never started its command",
        });
      }
      pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
      started = processStart(pid);
      if (started === undefined) {
        return yield* new HiddenTuiError({
          operation: "start",
          detail: `the hidden TUI (pid ${pid}) exited before it began`,
        });
      }
      const knownPid = pid;
      const knownStart = started;

      return {
        pid: knownPid,
        processStart: knownStart,
        begin: Effect.try({
          try: () => NodeFS.writeFileSync(gateFile, ""),
          catch: (cause) => new HiddenTuiError({ operation: "begin", detail: String(cause) }),
        }),
        screen: rex("read the screen", ["capture", "--session", session, "--trim"]),
        submit: (text) =>
          rex("type", ["send", "--session", session, text]).pipe(
            Effect.andThen(Effect.sleep(SUBMIT_PAUSE).pipe(wallClock)),
            Effect.andThen(rex("press Enter", ["send-key", "--session", session, "Enter"])),
            Effect.asVoid,
          ),
        turnSettled: pollUntil(() => {
          try {
            return NodeFS.readFileSync(spec.transcriptPath, "utf8").includes(
              '"subtype":"turn_duration"',
            );
          } catch {
            return false;
          }
        }, TURN_DURATION_TIMEOUT).pipe(
          Effect.flatMap((settled) =>
            settled
              ? Effect.void
              : Effect.logWarning("The hidden TUI's transcript has no turn_duration row", {
                  transcript: spec.transcriptPath,
                }),
          ),
        ),
        exited: pollUntil(() => !isSameProcess(knownPid, knownStart), Duration.infinity).pipe(
          Effect.asVoid,
        ),
        running: Effect.sync(() => isSameProcess(knownPid, knownStart)),
      } satisfies HiddenTuiSession;
    }),
  };
};
