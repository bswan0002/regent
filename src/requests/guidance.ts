/**
 * The built-in Delegate guidance (#44, "Delegate guidance"): when to use the Harness's own
 * subagent and when `regent_delegate`. It goes in the `regent_delegate` tool's description and
 * the Adapter's agent instructions; a Role's `instructions` extend or loosen it.
 *
 * Prior art: t3code's orchestration instructions (`orchestrationInstructions.ts`, commit
 * 73c1866), adapted to a Harness's subagent tool, which the Harness registry names.
 */

/** The guidance for a Harness whose native subagent tool is `subagentTool`, if it has one. */
export const delegateGuidance = (subagentTool: string | undefined): string =>
  subagentTool === undefined
    ? "Use regent_delegate for subagents. Don't poll a Child: its Reply Wakes you. As a Child, do the work yourself, and delegate only if your task or Role says to."
    : `Use your Harness's own subagent (${subagentTool} in the foreground) for short work you need back this turn, on your Harness and model, in your Workspace. Use regent_delegate when the work needs another Harness, model, or Role; its own Workspace; to run in the background or outlive this turn; or when the human or your task asks for a Thread. Never start a background ${subagentTool}; delegate instead. Don't poll a Child: its Reply Wakes you. As a Child, do the work yourself, and delegate only if your task or Role says to.`;
