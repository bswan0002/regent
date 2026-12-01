/**
 * Claude session birth in a hidden TUI (#11; #1 stories 26-31, "Driver interface").
 *
 * A Claude Thread born `tui` runs its first turn in Claude Code's interactive TUI, so the session
 * keeps the TUI's system prompt and tools for life: Claude fixes them at the first model request,
 * and Headless resumes keep them (turn spike, B and C). The first turn carries the Thread's first
 * Message, so birth costs no extra model turn (turn spike, candidate decision 7).
 *
 * The sequence (turn spike `bin/hidden`, findings section C):
 * 1. Open a detached Rex session that runs the Harness's birth command (Claude:
 *    `claude --session-id <uuid> --model <model> --permission-mode <mode> "<first Message>"`) in
 *    the Workspace, waiting at a gate.
 * 2. Record the `birth` Lease with the TUI's pid and launch token, then open the gate.
 * 3. Wait for the Adapter's `SessionStart` hook. With none after about 3 s, read the screen: the
 *    trust dialog means birth falls back to Headless (step 7).
 * 4. Wait for the turn's end (`Stop`, through the Turn ledger), then for the transcript's
 *    `turn_duration` row, which other Stop hooks write later (spike C1b).
 * 5. Type `/exit` and wait for the process to exit.
 * 6. Kill the Rex session, whatever happened, and record the exit, which releases the Lease.
 *    Later deliveries start Headless, and the Claude Driver resumes the session (amendment 8).
 * 7. Trust dialog: the Thread is marked born Headless and the delivery starts it Headless.
 *    regent never edits Claude's trust records (story 30).
 *
 * t3code has no counterpart: it creates every Claude session through the Agent SDK (prior-art
 * comment on #1, section 7).
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { EngineHandle, StoredEvent } from "../engine/Module.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { DriverError } from "../headless/Driver.ts";
import type { RoleLaunchSettings } from "../harness/roleLaunch.ts";
import { launchEnv } from "../headless/launchEnv.ts";
import { hashToken, newToken } from "../headless/launchToken.ts";
import {
  SESSION_STARTED_EVENT,
  TURN_ENDED_EVENT,
  TURN_STARTED_EVENT,
} from "../headless/readModel.ts";
import type { PermissionMode } from "../threads/vocabulary.ts";
import type { HiddenTui, HiddenTuiSession } from "./HiddenTui.ts";

/** The birth's TUI is running and holds the Lease. */
export const BIRTH_STARTED = "birth.started";
/** The birth's TUI has exited. Releases the Lease. */
export const BIRTH_EXITED = "birth.exited";
/** Claude's trust dialog blocked the birth: the Thread is born Headless instead. */
export const BIRTH_FELL_BACK = "birth.fell-back";

/** How long a TUI may take to fire `SessionStart` before regent reads its screen (story 30). */
const TRUST_CHECK_AFTER = Duration.seconds(3);
/** How often the screen is read after that. */
const TRUST_RECHECK = Duration.seconds(1);
/** A TUI with no `SessionStart` and no trust dialog by then has failed. */
const START_TIMEOUT = Duration.seconds(30);
/** After `/exit`, how long the TUI may take to exit before its Rex session is killed. */
const EXIT_TIMEOUT = Duration.seconds(10);

/**
 * Claude Code's folder-trust dialog. The turn spike saw "Quick safety check: Is this a project
 * you created or one you trust?" over "Yes, I trust this folder" (findings C2).
 */
const TRUST_DIALOG = /Yes, I trust this folder|Is this a project you created or one you trust/i;

export interface BirthThread {
  readonly threadId: string;
  readonly cwd: string;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  /** The Role's `[launch]` table (#64). */
  readonly launch: RoleLaunchSettings;
}

export interface BirthOptions {
  readonly engine: EngineHandle;
  readonly hiddenTui: HiddenTui;
  readonly socketPath: string;
}

/**
 * `born`: the session exists and its first turn ran. Otherwise the Thread is born Headless:
 * `trust-dialog` when Claude's trust dialog blocked the TUI, `no-terminal` when Rex could not
 * open one (as `regent doctor` warns).
 */
export type BirthOutcome =
  | { readonly born: true }
  | {
      readonly born: false;
      readonly cause: "trust-dialog" | "no-terminal";
      readonly detail?: string;
    };

const failed = (detail: string) =>
  new DriverError({ operation: "be born in a hidden TUI", detail });

export const makeBirth = (options: BirthOptions) => {
  const { engine, hiddenTui } = options;

  const report = (commandId: string, type: string, threadId: string, payload: unknown) =>
    engine.dispatch({ commandId, type, threadId, payload });

  /** Waits for `SessionStart`, reading the screen for the trust dialog while it has not come. */
  const awaitSessionStart = Effect.fn("Birth.awaitSessionStart")(function* (
    sessionStarted: Deferred.Deferred<void>,
    session: HiddenTuiSession,
  ) {
    const started = Deferred.await(sessionStarted).pipe(Effect.as("started" as const));
    const exited = session.exited.pipe(
      Effect.andThen(Effect.fail(failed("claude exited before its session started"))),
    );
    const startedOrExited = Effect.raceFirst(started, exited);
    let waited = TRUST_CHECK_AFTER;
    let result = yield* startedOrExited.pipe(Effect.timeoutOption(waited));
    while (Option.isNone(result)) {
      if (TRUST_DIALOG.test(yield* session.screen.pipe(Effect.orElseSucceed(() => "")))) {
        return "trust-dialog" as const;
      }
      if (Duration.isGreaterThanOrEqualTo(waited, START_TIMEOUT)) {
        return yield* failed(
          `claude reported no SessionStart within ${Duration.format(START_TIMEOUT)}`,
        );
      }
      waited = Duration.sum(waited, TRUST_RECHECK);
      result = yield* startedOrExited.pipe(Effect.timeoutOption(TRUST_RECHECK));
    }
    return result.value;
  });

  /**
   * Runs the birth. Holds no lock: the caller holds the Thread's. Interrupting it (an archive
   * cancelling the delivery) still kills the TUI and records its exit.
   */
  const birth = Effect.fn("Birth.birth")(function* (
    birthCommand: HarnessDefinition["birthCommand"],
    thread: BirthThread,
    prompt: string,
  ): Effect.fn.Return<BirthOutcome, DriverError> {
    const { threadId } = thread;
    const generation = SecureRandom.uuidV4Unsafe();
    // Always a new session: a failed birth's session may exist, and `--session-id` refuses one
    // that does.
    const sessionId = SecureRandom.uuidV4Unsafe();
    const token = newToken();
    const env = launchEnv({
      threadId,
      socketPath: options.socketPath,
      token,
      headless: false,
      roleEnv: thread.launch.env,
    });
    if (birthCommand === undefined) {
      return yield* failed("its Harness has no hidden TUI to be born in");
    }
    const command = yield* birthCommand({
      sessionId,
      cwd: thread.cwd,
      model: thread.model,
      permissionMode: thread.permissionMode,
      prompt,
      env,
      launchArgs: thread.launch.args,
    });

    let leased = false;
    let exitDetail = "the hidden TUI was stopped before its turn ended";
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // Subscribed before the TUI starts, so no hook's event can come first.
        const committed = yield* engine.subscribe;
        const sessionStarted = yield* Deferred.make<void>();
        const turnStarted = yield* Deferred.make<void>();
        const turnEnded = yield* Deferred.make<void>();
        const watched = (event: StoredEvent) => {
          switch (event.type) {
            case SESSION_STARTED_EVENT:
              return (event.payload as { readonly sessionId?: unknown }).sessionId === sessionId
                ? sessionStarted
                : undefined;
            case TURN_STARTED_EVENT:
              return turnStarted;
            case TURN_ENDED_EVENT:
              return turnEnded;
            default:
              return undefined;
          }
        };
        yield* committed.pipe(
          Stream.filter((event) => event.threadId === threadId),
          Stream.runForEach((event) => {
            const milestone = watched(event);
            return milestone === undefined ? Effect.void : Deferred.succeed(milestone, undefined);
          }),
          Effect.forkScoped,
        );

        // Runs after the hidden TUI's own finalizer has killed it, so the exit is recorded, and
        // the Lease released, only once the process is seen gone (#1, "Lease"). One that will not
        // die keeps its Lease, as Headless recovery leaves one (HeadlessModule `recover`).
        let launchedSession: HiddenTuiSession | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (!leased || launchedSession === undefined) return;
            if (yield* launchedSession.running) {
              return yield* Effect.logError("A hidden TUI will not exit; its Lease stays held", {
                threadId,
                pid: launchedSession.pid,
              });
            }
            yield* report(`${generation}:exited`, BIRTH_EXITED, threadId, {
              generation,
              detail: exitDetail,
              // The session is born once its first turn reached the model; before that, the
              // next delivery births a new one.
              turnStarted: Deferred.isDoneUnsafe(turnStarted),
            });
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("The hidden TUI's exit was not recorded", {
                threadId,
                cause: String(cause),
              }),
            ),
          ),
        );

        const launched = yield* Effect.result(
          hiddenTui.launch({
            label: `regent-birth-${threadId}`,
            cwd: thread.cwd,
            argv: command.argv,
            env,
            transcriptPath: command.transcriptPath,
          }),
        );
        if (launched._tag === "Failure") {
          if (launched.failure.unavailable === true) {
            yield* Effect.logWarning("No hidden TUI could be opened; birthing Headless", {
              threadId,
              detail: launched.failure.message,
            });
            return {
              born: false,
              cause: "no-terminal",
              detail: launched.failure.message,
            } satisfies BirthOutcome;
          }
          return yield* failed(launched.failure.message);
        }
        const session = launched.success;
        launchedSession = session;

        yield* report(`${generation}:started`, BIRTH_STARTED, threadId, {
          generation,
          pid: session.pid,
          processStart: session.processStart,
          sessionRef: sessionId,
          tokenHash: hashToken(token),
        }).pipe(Effect.mapError((error) => failed(`the Lease was refused: ${error.message}`)));
        leased = true;
        yield* session.begin.pipe(Effect.mapError((error) => failed(error.message)));

        if ((yield* awaitSessionStart(sessionStarted, session)) === "trust-dialog") {
          exitDetail = "Claude's trust dialog blocked the hidden TUI";
          return { born: false, cause: "trust-dialog" } satisfies BirthOutcome;
        }
        const ended = yield* Effect.raceFirst(
          Deferred.await(turnEnded).pipe(Effect.as(true)),
          session.exited.pipe(Effect.as(false)),
        );
        if (!ended) {
          // The turn took the delivery, so the session is born and the exit cut the turn.
          // Without one, the Thread stays unborn and the delivery's retry births it again.
          if (!Deferred.isDoneUnsafe(turnStarted)) {
            return yield* failed("claude exited before its first turn started");
          }
          exitDetail = "the hidden TUI exited during its first turn";
          return { born: true } satisfies BirthOutcome;
        }
        yield* session.turnSettled;
        yield* session.submit("/exit").pipe(Effect.mapError((error) => failed(error.message)));
        const exited = yield* session.exited.pipe(Effect.timeoutOption(EXIT_TIMEOUT));
        if (Option.isNone(exited)) {
          const screen = yield* session.screen.pipe(Effect.orElseSucceed(() => ""));
          yield* Effect.logWarning("The hidden TUI did not exit after /exit", {
            threadId,
            screen: screen.split("\n").slice(-15).join("\n"),
          });
        }
        exitDetail = Option.isSome(exited)
          ? "the hidden TUI exited after its first turn"
          : "the hidden TUI did not exit after /exit, so regent killed it";
        return { born: true } satisfies BirthOutcome;
      }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            exitDetail = error.message;
          }),
        ),
      ),
    );
  });

  return { birth };
};

export type Birth = ReturnType<typeof makeBirth>;
