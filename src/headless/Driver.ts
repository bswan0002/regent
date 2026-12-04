/**
 * The Driver port: how the Daemon runs one Harness Headless. One Driver per Harness; tests
 * swap in a fake.
 *
 * Follows t3code's scoped provider session (`packages/provider-core/src/server/ProviderAdapter.ts:567-649`,
 * commit 73c1866): opening a process is scoped, closing the scope stops it, and the process
 * reports what happens through an events Stream. Deviations:
 * - `stop` resolves on observed process exit, not on stream close (prior-art comment on #1,
 *   section 6), because the Lease is released only on exit.
 * - Events are normalized to regent's Turn ledger vocabulary, so the Daemon's turn and Inbox
 *   logic is the same for every Harness. Harness specifics (pi's settle probe, abort
 *   classification) stay inside the Driver.
 * - The Driver only runs a process. What regent knows about the Harness without running it
 *   (its Attach command, where its Turn ledger comes from, its transcript readers)
 *   is on its registry entry (`../harness/HarnessDefinition.ts`), as t3code keeps a driver's
 *   static metadata beside its `create`.
 * - t3code's `steerTurn` and `interruptTurn` name the turn they act on; regent's act on the
 *   running turn, because one process runs one Thread and the Supervisor checks the turn.
 *   A steer's later fate comes back as events (`steer-read`, `input-dropped`), as t3code's
 *   `steer.updated {pending|completed|cancelled}` does (`O2/Orchestrator.ts:3653-3790`).
 */
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { PermissionMode } from "../threads/vocabulary.ts";
import type { TurnFailure } from "./turnFailure.ts";

export class DriverError extends Schema.TaggedError<DriverError>()("DriverError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `The Headless process failed to ${this.operation}: ${this.detail}`;
  }
}

/**
 * The Harness answered a prompt or steer, after its send, with a refusal: pi's `success:false`,
 * a Codex error reply. It holds nothing of the prompt, so the delivery goes back to the Inbox
 * (ADR-0017). Any other failure after the send leaves the prompt's fate unknown.
 */
export class InputRefused extends Schema.TaggedError<InputRefused>()("InputRefused", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `The Harness refused to ${this.operation}: ${this.detail}`;
  }
}

/**
 * The Harness cannot resume the Thread's session: its transcript or session file is gone or
 * holds no conversation, or the Harness said so ("No conversation found"). The Thread recovers
 * in a new session seeded from its own record, unless the old one may still be live (#14).
 */
export class SessionLost extends Schema.TaggedError<SessionLost>()("SessionLost", {
  sessionRef: Schema.String,
  detail: Schema.String,
  /** When the session's file last changed, if it exists: a recent change may mean a writer. */
  modifiedAt: Schema.optionalKey(Schema.Number),
}) {
  override get message(): string {
    return `The Harness cannot resume session ${this.sessionRef}: ${this.detail}`;
  }
}

/** A lost session as a command payload reports it. */
export const lostReport = (lost: SessionLost) => ({
  sessionRef: lost.sessionRef,
  detail: lost.detail,
  ...(lost.modifiedAt === undefined ? {} : { modifiedAt: lost.modifiedAt }),
});

export interface StartSpec {
  readonly threadId: string;
  /** The Thread as the user names it (`project/name`), for a Harness that labels its sessions. */
  readonly label?: string;
  readonly cwd: string;
  /** Undefined: nothing named one, so the Harness runs its own default (#245). */
  readonly model: string | undefined;
  readonly permissionMode: PermissionMode;
  /** The Harness session to resume, or undefined to create one. */
  readonly sessionRef: string | undefined;
  /**
   * The session has turns, so it must be resumed. Its transcript or file missing or empty is
   * then a lost session (`SessionLost`), never a cue to start it anew under the same ref.
   */
  readonly mustResume: boolean;
  /** Already scrubbed, with the Role's `[launch] env` and regent's variables set. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * The Role's `[launch] args` (#64), checked against the Harness's `roleLaunch` when the Role
   * was validated. The Driver maps them onto its launch.
   */
  readonly launchArgs: ReadonlyArray<string>;
  /**
   * The Thread has a Parent, so a native question the Harness asks while Headless is redirected
   * to `regent_ask` instead of becoming an Attention item (#51). Absent: no Parent.
   */
  readonly hasParent?: boolean;
}

/**
 * What a Headless Child is told when it asks a native question (Claude's AskUserQuestion, Codex's
 * `request_user_input`): its Parent answers Questions through `regent_ask` (#44, story 73).
 */
export const ASK_REDIRECT = "Use regent_ask; nobody is at this terminal.";

/** How a turn ended. A turn regent or the user cut short is `interrupted`, never `failed`. */
export type TurnOutcome = "completed" | "interrupted" | "failed";

export type DriverEvent =
  /**
   * The Harness started working: on a delivered prompt, or by itself. `byHuman`: the user started it
   * by typing in a TUI that shares the process (Codex, ADR-0012), so it resets the Wake budget.
   */
  | { readonly type: "turn-started"; readonly byHuman?: boolean }
  /** The Harness is idle again and will not continue on its own. */
  | {
      readonly type: "turn-ended";
      readonly outcome: TurnOutcome;
      readonly finalText: string | undefined;
      /** The `ref`s of the prompts this turn consumed, when the Harness reports them. */
      readonly promptRefs?: ReadonlyArray<string>;
      /** Why a turn failed, when it did. */
      readonly detail?: string;
      /** A failed turn's failure, as the Driver classed it. A failed turn with none is `unknown`. */
      readonly failure?: TurnFailure;
      /**
       * The user stopped the turn (Esc) in a TUI that shares the process (Codex, ADR-0012): it ended
       * interrupted, and regent did not ask. Holds the Inbox until they next speak (amendment 11).
       */
      readonly byHuman?: boolean;
    }
  /** The Harness read a steer into the running turn: pi echoed it, Claude started it. */
  | { readonly type: "steer-read"; readonly ref: string }
  /**
   * The Harness dropped a prompt or steer it had accepted, unread: it will never run (pi's
   * `clear_queue` before an abort, Claude cancelling a queued command).
   */
  | { readonly type: "input-dropped"; readonly ref: string }
  /**
   * The model the Harness runs, once the Driver learns it: Claude's `init`, pi's state, Codex's
   * thread. A Thread with no model records it (#245).
   */
  | { readonly type: "model-reported"; readonly model: string }
  /** The Harness moved to another session (pi `ctx.newSession`, Claude `/clear`). */
  | { readonly type: "session-changed"; readonly sessionRef: string }
  /**
   * The Harness compacted the session's context. Only a Harness whose registry entry puts the
   * context back through its Driver (`contextReinjection: "driver"`, Codex) reports it.
   */
  | { readonly type: "context-compacted" }
  /**
   * The Harness asked for a person in a way that is not an Approval (a pi extension dialog,
   * Claude's AskUserQuestion or ExitPlanMode, an MCP elicitation), and the Driver answered it
   * so a Headless run never hangs (amendment 9 of #1). Raises an Attention item.
   */
  | {
      readonly type: "dialog-cancelled";
      readonly method: string;
      readonly title: string;
      /** What it asked, such as the questions or the proposed plan, for the user to read. */
      readonly detail?: string;
    }
  /**
   * A tool call outside the Thread's Permission mode waits for the user (Claude `canUseTool`, #12).
   * The Driver holds the call until `answerApproval`, or until the Harness withdraws it.
   */
  | { readonly type: "approval-requested"; readonly request: ApprovalRequest }
  /**
   * The Harness withdrew a pending request (the turn was interrupted, or the session closed), so
   * an answer can no longer reach it.
   */
  | { readonly type: "approval-withdrawn"; readonly requestId: string }
  /** Live activity for Peek only. Not recorded. */
  | {
      readonly type: "activity";
      readonly activity:
        | { readonly kind: "tool-started"; readonly tool: string; readonly summary: string }
        | { readonly kind: "tool-ended"; readonly tool: string; readonly isError: boolean }
        | { readonly kind: "text"; readonly text: string };
    };

/** A tool call waiting for the user's answer. */
export interface ApprovalRequest {
  /** The Harness's id for the call, unique within the process. */
  readonly requestId: string;
  readonly tool: string;
  readonly input: unknown;
  /** Permission updates that would stop Claude asking again this session. */
  readonly suggestions: ReadonlyArray<unknown>;
  /** Claude's own sentence for the request, such as "Claude wants to write foo.txt". */
  readonly title?: string;
  /** Why Claude asked. */
  readonly reason?: string;
  readonly blockedPath?: string;
}

/** The user's answer to an Approval. `session` also allows the same call for the rest of the session. */
export type ApprovalAnswer =
  | { readonly decision: "allow"; readonly scope: "once" | "session" }
  | { readonly decision: "deny"; readonly reason?: string };

/** What `regent set` changes on a running process. */
export interface LiveSettings {
  readonly model?: string;
  readonly permissionMode?: PermissionMode;
}

export interface ProcessExit {
  readonly code: number | undefined;
  readonly detail: string;
  /**
   * The process could not resume its session after all (Claude's "No conversation found", or
   * its `resume_return` dialog in a Headless resume), so it ended.
   */
  readonly resumeFailed?: SessionLost;
}

/**
 * A prompt or steer, and the delivery it carries. A Harness that records an id with each prompt
 * (Claude's message `uuid`, Codex's `clientUserMessageId`) is given one derived from the
 * delivery id alone, so a restarted Daemon can find the prompt in the Harness's own record.
 */
export interface PromptInput {
  readonly deliveryId: string;
  readonly text: string;
  /**
   * Records the delivery's send (ADR-0017). The Driver runs it, and waits for it, immediately
   * before the write that may put bytes in the process. When it fails, the Driver writes nothing
   * and fails with its error. After it, the Driver fails with `InputRefused` only on the
   * Harness's explicit refusal; the Supervisor stops a process that fails any other way.
   */
  readonly handOver: Effect.Effect<void, DriverError>;
}

export interface HeadlessProcess {
  readonly pid: number;
  /** With the pid, identifies the process for the Lease. See `processIdentity.ts`. */
  readonly processStart: string;
  /** The Harness session this process writes, learned at start. */
  readonly sessionRef: string;
  /**
   * Delivers a prompt the way `queue` mode means: it starts a turn when idle, or waits for the
   * current one to finish. Resolves once the Harness has accepted it; `handled` means no turn
   * will start for it (a command the Harness consumed).
   */
  readonly prompt: (input: PromptInput) => Effect.Effect<
    {
      readonly disposition: "started" | "queued" | "handled";
      /** An id the Harness echoes in `turn-ended.promptRefs`, when it has one. */
      readonly ref?: string;
    },
    DriverError | InputRefused
  >;
  /**
   * Delivers a prompt into the running turn, the way `steer` mode means: pi
   * `streamingBehavior: "steer"`, Claude `priority: "next"`. `queued` means the Harness holds
   * it for the running turn; whether it read it comes later as `steer-read` or
   * `input-dropped`. `started` means no turn was running, so it started one.
   */
  readonly steer: (input: PromptInput) => Effect.Effect<
    {
      readonly disposition: "started" | "queued" | "handled";
      readonly ref: string;
    },
    DriverError | InputRefused
  >;
  /**
   * Stops the running turn, keeping the process. Resolves when the Harness acknowledges; the
   * turn's end still arrives as `turn-ended` with outcome `interrupted`. Prompts and steers
   * the Harness held unread are dropped first, and reported as `input-dropped`.
   */
  readonly interrupt: Effect.Effect<void, DriverError>;
  /** Ends when the process exits. */
  readonly events: Stream.Stream<DriverEvent>;
  /** Resolves when the process has exited. */
  readonly exited: Effect.Effect<ProcessExit>;
  /**
   * Asks the process to stop and resolves only once it has exited. Interrupting it leaves no
   * process behind for long: the Supervisor's shutdown cuts a slow stop short (#435).
   */
  readonly stop: Effect.Effect<ProcessExit>;
  /**
   * Hands the user's answer to a pending Approval to the Harness. `false`: the request is no longer
   * pending (withdrawn, or never made). Only Harnesses that ask for Approvals have it.
   */
  readonly answerApproval?: (requestId: string, answer: ApprovalAnswer) => Effect.Effect<boolean>;
  /**
   * Applies new settings to the running session. A Driver without it gets them at its next
   * launch, and the Supervisor restarts it when it is idle.
   */
  readonly applySettings?: (settings: LiveSettings) => Effect.Effect<void, DriverError>;
  /**
   * Whether work the Harness runs by itself is pending: background tasks or a scheduled wakeup
   * that would start a turn later. Idle teardown waits for it, up to a cap (amendment 12 of #1).
   */
  readonly pendingWork?: Effect.Effect<boolean>;
  /**
   * Where a TUI joins this process as a second client (Codex's `unix://` app-server socket),
   * for a Harness whose Attach style is `shared`.
   */
  readonly attachEndpoint?: string;
  /**
   * A TUI joined the process (`true`) or left it (`false`), for a Harness whose Attach style is
   * `shared`. While one is attached, the Driver leaves Approvals and dialogs to the user in the TUI and
   * reports none; when it leaves, the ones still pending are handled as Headless.
   */
  readonly setTuiAttached?: (attached: boolean) => Effect.Effect<void>;
}

export interface HeadlessDriver {
  /** The process lives until `stop`, its own exit, or the scope closing. */
  readonly start: (
    spec: StartSpec,
  ) => Effect.Effect<HeadlessProcess, DriverError | SessionLost, Scope.Scope>;
}
