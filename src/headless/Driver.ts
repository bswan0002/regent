/**
 * The driver port: how the daemon runs one harness headless. One driver per harness; tests
 * swap in a fake.
 *
 * Follows t3code's scoped provider session (`packages/provider-core/src/server/ProviderAdapter.ts:567-649`,
 * commit 73c1866): opening a process is scoped, closing the scope stops it, and the process
 * reports what happens through an events Stream. Deviations:
 * - `stop` resolves on observed process exit, not on stream close (prior-art comment on #1,
 *   section 6), because the lease is released only on exit.
 * - Events are normalized to regent's Turn ledger vocabulary, so the daemon's turn and inbox
 *   logic is the same for every harness. Harness specifics (pi's settle probe, abort
 *   classification) stay inside the driver.
 * - The driver only runs a process. What regent knows about the harness without running it
 *   (its attach command, where its Turn ledger comes from, its transcript readers)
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
import type { SelectedSkill, SkillForm } from "./mentions.ts";
import type { TurnFailure } from "./turnFailure.ts";

export class DriverError extends Schema.TaggedError<DriverError>()("DriverError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `The headless process failed to ${this.operation}: ${this.detail}`;
  }
}

/**
 * The harness answered a prompt or steer, after its send, with a refusal: pi's `success:false`,
 * a Codex error reply. It holds nothing of the prompt, so the delivery goes back to the inbox
 * (ADR-0017). Any other failure after the send leaves the prompt's fate unknown.
 */
export class InputRefused extends Schema.TaggedError<InputRefused>()("InputRefused", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `The harness refused to ${this.operation}: ${this.detail}`;
  }
}

/**
 * The harness cannot resume the Thread's session: its transcript or session file is gone or
 * holds no conversation, or the harness said so ("No conversation found"). The Thread recovers
 * in a new session seeded from its own record, unless the old one may still be live (#14).
 */
export class SessionLost extends Schema.TaggedError<SessionLost>()("SessionLost", {
  sessionRef: Schema.String,
  detail: Schema.String,
  /** When the session's file last changed, if it exists: a recent change may mean a writer. */
  modifiedAt: Schema.optionalKey(Schema.Number),
}) {
  override get message(): string {
    return `The harness cannot resume session ${this.sessionRef}: ${this.detail}`;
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
  /** The Thread as the user names it (`project:name`), for a harness that labels its sessions. */
  readonly label?: string;
  readonly cwd: string;
  /** Undefined: nothing named one, so the harness runs its own default (#245). */
  readonly model: string | undefined;
  /**
   * In the harness's own words (#808), checked against its registry entry's levels. Undefined:
   * nothing named one, so the harness runs its own default.
   */
  readonly effort?: string | undefined;
  readonly permissionMode: PermissionMode;
  /** The harness session to resume, or undefined to create one. */
  readonly sessionRef: string | undefined;
  /**
   * The session has turns, so it must be resumed. Its transcript or file missing or empty is
   * then a lost session (`SessionLost`), never a cue to start it anew under the same ref.
   */
  readonly mustResume: boolean;
  /** Already scrubbed, with the role's `[launch] env` and regent's variables set. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * The role's `[launch] args` (#64), checked against the harness's `roleLaunch` when the role
   * was validated. The driver maps them onto its launch.
   */
  readonly launchArgs: ReadonlyArray<string>;
  /**
   * The Thread has a parent, so a native question the harness asks while headless is redirected
   * to `regent_ask` instead of becoming an attention item (#51). Absent: no parent.
   */
  readonly hasParent?: boolean;
  /**
   * The role's `<regent-role>` block, for the session's instructions. Only for a harness whose
   * registry entry says `roleInstructions: "session"` or `"live"`, and only when the role has instructions.
   */
  readonly roleInstructions?: string;
  /**
   * What the session's first prompt would open with (`threads.session_seed`), for the session's
   * instructions too: a TUI is about to join the process, so the user may type that prompt, and
   * regent cannot add to it (#851). Only for a harness that takes `roleInstructions`.
   */
  readonly seed?: string;
}

/**
 * What a headless child is told when it asks a native question (Claude's AskUserQuestion, Codex's
 * `request_user_input`): its parent answers questions through `regent_ask` (#44, story 73).
 */
export const ASK_REDIRECT = "Use regent_ask; nobody is at this terminal.";

/** How a turn ended. A turn regent or the user cut short is `interrupted`, never `failed`. */
export type TurnOutcome = "completed" | "interrupted" | "failed";

export type DriverEvent =
  /**
   * The harness started working: on a delivered prompt, or by itself. `byHuman`: the user started it
   * by typing in a TUI that shares the process (Codex, ADR-0012), so it resets the Wake budget.
   */
  | { readonly type: "turn-started"; readonly byHuman?: boolean }
  /** The harness is idle again and will not continue on its own. */
  | {
      readonly type: "turn-ended";
      readonly outcome: TurnOutcome;
      readonly finalText: string | undefined;
      /** The native item carrying this exact final. It may later become unavailable. */
      readonly finalItemId?: string;
      /** The `ref`s of the prompts this turn consumed, when the harness reports them. */
      readonly promptRefs?: ReadonlyArray<string>;
      /** Why a turn failed, when it did. */
      readonly detail?: string;
      /** A failed turn's failure, as the driver classed it. A failed turn with none is `unknown`. */
      readonly failure?: TurnFailure;
      /**
       * The user stopped the turn (Esc) in a TUI that shares the process (Codex, ADR-0012): it ended
       * interrupted, and regent did not ask. Holds the inbox until they next speak (amendment 11).
       */
      readonly byHuman?: boolean;
    }
  /** The harness read a steer into the running turn: pi echoed it, Claude started it. */
  | { readonly type: "steer-read"; readonly ref: string }
  /**
   * The harness dropped a prompt or steer it had accepted, unread: it will never run (pi's
   * `clear_queue` before an abort, Claude cancelling a queued command).
   */
  | { readonly type: "input-dropped"; readonly ref: string }
  /**
   * What the harness showed about an input it took (#900): the id its own record gives the
   * prompt, and the skill it loaded for it. Neither says how the delivery stands, so it moves no
   * status, and its absence means nothing.
   */
  | {
      readonly type: "input-evidence";
      readonly deliveryId: string;
      /** The `NativeHistoryItem.inputId` of the prompt's entry in the harness's history. */
      readonly inputId?: string;
      /** Only on the harness's own evidence that it loaded the skill, never on a request for it. */
      readonly skillLoaded?: string;
    }
  /**
   * The model the harness runs, once the driver learns it: Claude's `init`, pi's state, Codex's
   * thread. A Thread with no model records it (#245).
   */
  | { readonly type: "model-reported"; readonly model: string }
  /** The harness moved to another session (pi `ctx.newSession`, Claude `/clear`). */
  | { readonly type: "session-changed"; readonly sessionRef: string }
  /**
   * The harness compacted the session's context. Only a harness whose registry entry puts the
   * context back through its driver (`contextReinjection: "driver"`, Codex) reports it.
   */
  | { readonly type: "context-compacted" }
  /**
   * The harness asked for a person in a way that is not an approval (a pi extension dialog,
   * Claude's AskUserQuestion or ExitPlanMode, an MCP elicitation), and the driver answered it
   * so a headless run never hangs (amendment 9 of #1). Raises an attention item.
   */
  | {
      readonly type: "dialog-cancelled";
      readonly method: string;
      readonly title: string;
      /** What it asked, such as the questions or the proposed plan, for the user to read. */
      readonly detail?: string;
    }
  /**
   * A tool call outside the Thread's permission mode waits for the user (Claude `canUseTool`, #12).
   * The driver holds the call until `answerApproval`, or until the harness withdraws it.
   */
  | { readonly type: "approval-requested"; readonly request: ApprovalRequest }
  /**
   * The harness withdrew a pending request (the turn was interrupted, or the session closed), so
   * an answer can no longer reach it.
   */
  | { readonly type: "approval-withdrawn"; readonly requestId: string }
  /**
   * Provisional assistant text for Chat. Correlate by the transcript's nativeId
   * or, when it is unknown or changes, a turn-local textId. A complete text
   * activity replaces those deltas. Only nativeId can match a transcript row.
   */
  | {
      readonly type: "text-delta";
      readonly textId?: string;
      readonly nativeId?: string;
      readonly text: string;
    }
  /** Live activity for Chat and peek. Not recorded. */
  | {
      readonly type: "activity";
      readonly activity:
        | {
            readonly kind: "tool-started";
            readonly tool: string;
            readonly toolId?: string;
            readonly summary: string;
          }
        | {
            readonly kind: "tool-ended";
            readonly tool: string;
            readonly toolId?: string;
            readonly isError: boolean;
          }
        | {
            readonly kind: "text";
            readonly text: string;
            readonly textId?: string;
            /** The corresponding transcript row, when known. */
            readonly nativeId?: string;
            /** Retract any provisional text. No reply body is available to present or record. */
            readonly hidden?: true;
          };
    };

/** A tool call waiting for the user's answer. */
export interface ApprovalRequest {
  /** The harness's id for the call, unique within the process. */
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

/** The user's answer to an approval. `session` also allows the same call for the rest of the session. */
export type ApprovalAnswer =
  | { readonly decision: "allow"; readonly scope: "once" | "session" }
  | { readonly decision: "deny"; readonly reason?: string };

/**
 * What `regent set` changes on a running process. A driver fails `applySettings` for one it
 * cannot apply live, and the Supervisor restarts the process when idle to apply it.
 */
export interface LiveSettings {
  readonly model?: string;
  /** Null clears it back to the harness's default (#808). */
  readonly effort?: string | null;
  readonly permissionMode?: PermissionMode;
}

/** A setting a driver can change in a running process; `clearEffort` is a null effort. */
export type LiveSetting = keyof LiveSettings | "clearEffort";

/**
 * Why a driver cannot apply `settings` live, or undefined when it can: a setting outside `live`.
 * The driver fails `applySettings` with it, so the Supervisor restarts the process when idle, and
 * the next launch reads the Thread.
 */
export const notLive = (
  settings: LiveSettings,
  live: ReadonlyArray<LiveSetting>,
): DriverError | undefined => {
  const needsLaunch = (Object.keys(settings) as Array<keyof LiveSettings>).flatMap((key) =>
    settings[key] === undefined
      ? []
      : key === "effort" && settings.effort === null
        ? live.includes("clearEffort")
          ? []
          : ["a cleared effort"]
        : live.includes(key)
          ? []
          : [key],
  );
  return needsLaunch.length === 0
    ? undefined
    : new DriverError({
        operation: "apply settings",
        detail: `${needsLaunch.join(", ")} takes a new launch`,
      });
};

export interface ProcessExit {
  readonly code: number | undefined;
  readonly detail: string;
  /**
   * The process could not resume its session after all (Claude's "No conversation found", or
   * its `resume_return` dialog in a headless resume), so it ended.
   */
  readonly resumeFailed?: SessionLost;
}

/** A skill by the harness's own name for it, and the rest of the prompt. */
export interface SkillInvocation {
  readonly name: string;
  readonly args: string;
}

/** The skills a prompt's authors selected, and the whole prompt with them written another way. */
export interface SkillSelection {
  /** Each once, in the order the prompt first names them. Never empty. */
  readonly selected: ReadonlyArray<SelectedSkill>;
  readonly write: (form: SkillForm) => string;
}

/**
 * A prompt or steer, and the delivery it carries. A harness that records an id with each prompt
 * (Claude's message `uuid`, Codex's `clientUserMessageId`) is given one derived from the
 * delivery id alone, so a restarted daemon can find the prompt in the harness's own record.
 */
export interface PromptInput {
  readonly deliveryId: string;
  /** What to send, complete and readable on its own. */
  readonly text: string;
  /**
   * The same prompt as the skill its author selected and that skill's arguments (#900). A driver
   * that can start the skill its harness's own way sends this instead of `text`. It chooses
   * before the write, and never sends the other form after it.
   */
  readonly skill?: SkillInvocation;
  /**
   * Every skill selected in the prompt, wherever its text names them (#904). A driver whose
   * harness takes skills beside the text gives it all of them, or else sends `text`: never some.
   */
  readonly skills?: SkillSelection;
  /**
   * Records the delivery's send (ADR-0017), with the text the driver writes. The driver runs it,
   * and waits for it, immediately before the write that may put bytes in the process. When it fails, the driver writes nothing
   * and fails with its error. After it, the driver fails with `InputRefused` only on the
   * harness's explicit refusal; the Supervisor stops a process that fails any other way.
   */
  readonly handOver: (sent: string) => Effect.Effect<void, DriverError>;
}

export interface HeadlessProcess {
  readonly pid: number;
  /** With the pid, identifies the process for the lease. See `processIdentity.ts`. */
  readonly processStart: string;
  /** The harness session this process writes, learned at start. */
  readonly sessionRef: string;
  /**
   * Delivers a prompt the way `queue` mode means: it starts a turn when idle, or waits for the
   * current one to finish. Resolves once the harness has accepted it; `handled` means no turn
   * will start for it (a command the harness consumed).
   */
  readonly prompt: (input: PromptInput) => Effect.Effect<
    {
      readonly disposition: "started" | "queued" | "handled";
      /** An id the harness echoes in `turn-ended.promptRefs`, when it has one. */
      readonly ref?: string;
    },
    DriverError | InputRefused
  >;
  /**
   * Delivers a prompt into the running turn, the way `steer` mode means: pi
   * `streamingBehavior: "steer"`, Claude `priority: "next"`. `queued` means the harness holds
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
   * Stops the running turn, keeping the process. Resolves when the harness acknowledges; the
   * turn's end still arrives as `turn-ended` with outcome `interrupted`. Prompts and steers
   * the harness held unread are dropped first, and reported as `input-dropped`.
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
   * Hands the user's answer to a pending approval to the harness. `false`: the request is no longer
   * pending (withdrawn, or never made). Only harnesses that ask for approvals have it.
   */
  readonly answerApproval?: (requestId: string, answer: ApprovalAnswer) => Effect.Effect<boolean>;
  /**
   * Applies new settings to the running session. A driver without it gets them at its next
   * launch, and the Supervisor restarts it when it is idle.
   */
  readonly applySettings?: (settings: LiveSettings) => Effect.Effect<void, DriverError>;
  /**
   * Puts the role's current `<regent-role>` block (undefined: the role has no instructions) in
   * place of the one the session's instructions hold, for the session's next request (#848). Only
   * for a harness whose registry entry says `roleInstructions: "live"`: its session takes
   * new instructions live (OpenCode); without it, a role edit reaches the session at its next
   * launch.
   */
  readonly setRoleInstructions?: (block: string | undefined) => Effect.Effect<void, DriverError>;
  /**
   * Whether work the harness runs by itself is pending: background tasks or a scheduled wakeup
   * that would start a turn later. Idle teardown waits for it, up to a cap (amendment 12 of #1).
   */
  readonly pendingWork?: Effect.Effect<boolean>;
  /**
   * Where a TUI joins this process as a second client (Codex's `unix://` app-server socket),
   * for a harness whose attach style is `shared`.
   */
  readonly attachEndpoint?: string;
  /**
   * A TUI joined the process (`true`) or left it (`false`), for a harness whose attach style is
   * `shared`. While one is attached, the driver leaves approvals and dialogs to the user in the TUI and
   * reports none; when it leaves, the ones still pending are handled as headless.
   */
  readonly setTuiAttached?: (attached: boolean) => Effect.Effect<void>;
}

export interface HeadlessDriver {
  /** The process lives until `stop`, its own exit, or the scope closing. */
  readonly start: (
    spec: StartSpec,
  ) => Effect.Effect<HeadlessProcess, DriverError | SessionLost, Scope.Scope>;
}
