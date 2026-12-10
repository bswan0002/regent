/**
 * The built-in create guidance (#44): when to use the harness's own subagent and when
 * `regent_create`. It goes in the `regent_create` tool's description and
 * the adapter's agent instructions; a role's `instructions` extend or loosen it. It also says to
 * send several pieces of work as one batch (#150).
 *
 * Prior art: t3code's orchestration instructions (`orchestrationInstructions.ts`, commit
 * 73c1866), adapted to a harness's subagent tool, which the harness registry names.
 */

/** Holds that differ by harness (Claude's subagents and background tasks) stay in the user docs. */
export const REPLY_HOLD_GUIDANCE =
  "A regent_wait you started holds your Reply until you get its result; a background shell does not.";

const BATCH_GUIDANCE =
  "To hand several pieces of work out at once, give `regent_create` several targets; `wake: all` wakes you once with every Reply.";

/**
 * For a harness with no subagent tool of its own. A bare "use the create tool" made agents refuse
 * a `regent` command the human gave them (#278).
 */
const SHELL_GUIDANCE =
  "A `regent` command in your shell acts as your Thread too: run one when your task, role, or the human gives it.";

/** The guidance for a harness whose native subagent tool is `subagentTool`, if it has one. */
export const createGuidance = (subagentTool: string | undefined): string =>
  subagentTool === undefined
    ? `regent_create starts a subagent as a child Thread. ${SHELL_GUIDANCE} ${BATCH_GUIDANCE} Don't poll a child: its Reply wakes you. As a child, do the work yourself, and create Threads only if your task or role says to.`
    : `Use your harness's own subagent (${subagentTool} in the foreground) for short work you need back this turn, on your harness and model, in your workspace. Use regent_create when the work needs another harness, model, or role; its own workspace; to run in the background or outlive this turn; or when the human or your task asks for a Thread. Never start a background ${subagentTool}; create a Thread instead. ${BATCH_GUIDANCE} Don't poll a child: its Reply wakes you. As a child, do the work yourself, and create Threads only if your task or role says to.`;
