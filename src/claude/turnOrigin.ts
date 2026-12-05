/**
 * Who started a Claude turn, read from its `UserPromptSubmit` prompt (#1, "Turn ledger";
 * amendment 7).
 *
 * - `regent`: a prompt regent delivered, carrying Messages.
 * - `continuation`: regent's continuation after a cut-off turn. Its text follows t3code's
 *   (`apps/server/src/orchestration-v2/RestartContinuation.ts:39-40`, commit 73c1866); crash
 *   recovery (#13) and detach (#10) deliver it.
 * - `subagent`: a background subagent's hand-back, which Claude delivers as
 *   `<agent-message from=…>` (turn spike, A3e).
 * - `human`: a prompt typed in an attached TUI.
 * - `harness`: a turn Claude started by itself: a background task's notification, a scheduled
 *   wakeup, or a Monitor event. In a headless session nobody types, so any prompt regent did
 *   not deliver is one of these. These never count as the user speaking.
 *
 * t3code tells these apart from the SDK stream (`ClaudeAdapterV2.ts:6698-6721,6864-6875`).
 * regent reads hooks, which see the prompt text but not its source, so it matches the text
 * against what it delivered (turn spike, candidate decision 4).
 *
 * Limit: in an attached TUI, a scheduled wakeup's prompt has no marker, so it reads as the user
 * here. On Claude Code 2.1.337 (#739) a `/loop` wakeup fires `UserPromptSubmit` with the typed
 * `/loop` text and the same fields as a typed prompt, and its `scheduled_task_fire` row and the
 * prompt row (`turnOrigin: "scheduled"`) reach the transcript only after the hook runs. A Monitor
 * event's prompt is a `<task-notification>`, so it is marked. The transcript row's `turnOrigin`
 * settles it when the turn ends (`transcript.ts`; the Turn ledger's `confirmsHumanAtEnd`): only
 * then does a turn reset the wake budget and put a settled Thread back in play, and one that was
 * not the user's becomes `harness`. A turn with no `UserPromptSubmit` takes its origin from that row
 * alone (`unstartedTurnOrigin`).
 */
export type TurnOrigin = "human" | "regent" | "continuation" | "subagent" | "harness";

export const CONTINUATION_TEXT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running.";

export interface OriginInput {
  readonly prompt: string;
  /** Whether the prompt carries a delivery regent made. */
  readonly delivered: boolean;
  /** Whether the session runs in an attached TUI, where the user types. */
  readonly attached: boolean;
}

export const claudeTurnOrigin = ({ prompt, delivered, attached }: OriginInput): TurnOrigin => {
  const text = prompt.trimStart();
  if (text.startsWith("<agent-message")) return "subagent";
  if (text.includes(CONTINUATION_TEXT)) return "continuation";
  if (delivered) return "regent";
  // A background task's notice reads the same headless or attached.
  if (text.startsWith("<task-notification")) return "harness";
  return attached ? "human" : "harness";
};

export interface UnstartedInput {
  /** Whether a delivery regent sent was waiting for its turn. */
  readonly delivered: boolean;
  /** Whether the session runs in an attached TUI, where the user types. */
  readonly attached: boolean;
  /** The transcript row's `turnOrigin` for the turn's prompt, if a row was read. */
  readonly transcriptOrigin: string | undefined;
}

/**
 * Who started a Claude turn whose `UserPromptSubmit` never arrived, seen only at its Stop: a lost
 * hook, or a turn Claude started without one. A prompt the user types while the last turn's Stop hooks
 * run is one: Claude Code queues it and fires no `UserPromptSubmit` for it (#58).
 *
 * With no prompt text to read, only a transcript row saying `human` makes it the user's. Without a
 * row it is the harness's, unlike a turn with a `UserPromptSubmit`, whose text stands.
 */
export const unstartedTurnOrigin = ({
  delivered,
  attached,
  transcriptOrigin,
}: UnstartedInput): TurnOrigin => {
  if (delivered) return "regent";
  return attached && transcriptOrigin === "human" ? "human" : "harness";
};
