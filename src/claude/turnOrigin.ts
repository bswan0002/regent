/**
 * Who started a Claude turn, read from its `UserPromptSubmit` prompt (#1, "Turn ledger";
 * amendment 7).
 *
 * - `regent`: a prompt regent delivered, carrying Messages.
 * - `continuation`: regent's Continuation after a cut-off turn. Its text follows t3code's
 *   (`apps/server/src/orchestration-v2/RestartContinuation.ts:39-40`, commit 73c1866); crash
 *   recovery (#13) and Detach (#10) deliver it.
 * - `subagent`: a background subagent's hand-back, which Claude delivers as
 *   `<agent-message from=…>` (turn spike, A3e).
 * - `ben`: a prompt typed in an Attached TUI.
 * - `harness`: a turn Claude started by itself: a background task's notification, a scheduled
 *   wakeup, or a Monitor event. In a Headless session nobody types, so any prompt regent did
 *   not deliver is one of these. These never count as Ben speaking.
 *
 * t3code tells these apart from the SDK stream (`ClaudeAdapterV2.ts:6698-6721,6864-6875`).
 * regent reads hooks, which see the prompt text but not its source, so it matches the text
 * against what it delivered (turn spike, candidate decision 4).
 *
 * Limit: in an Attached TUI, a scheduled wakeup's or Monitor event's prompt has no marker, so it
 * reads as Ben here. The transcript row's `turnOrigin` settles it when the turn ends
 * (`transcript.ts`; `HeadlessModule` `benTurnEnded`): only then does a turn reset the Wake
 * budget, and one that was not Ben's becomes `harness`. A prompt typed while Stop hooks run gets
 * no `UserPromptSubmit` at all (#58); its turn takes its origin from that row alone.
 */
export type TurnOrigin = "ben" | "regent" | "continuation" | "subagent" | "harness";

export const CONTINUATION_TEXT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running.";

export interface OriginInput {
  readonly prompt: string;
  /** Whether the prompt carries a delivery regent made. */
  readonly delivered: boolean;
  /** Whether the session runs in an Attached TUI, where Ben types. */
  readonly attached: boolean;
}

export const claudeTurnOrigin = ({ prompt, delivered, attached }: OriginInput): TurnOrigin => {
  const text = prompt.trimStart();
  if (text.startsWith("<agent-message")) return "subagent";
  if (text.includes(CONTINUATION_TEXT)) return "continuation";
  if (delivered) return "regent";
  // A background task's notice reads the same Headless or Attached.
  if (text.startsWith("<task-notification")) return "harness";
  return attached ? "ben" : "harness";
};
