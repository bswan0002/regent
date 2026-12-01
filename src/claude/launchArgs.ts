/**
 * A Claude Role's `[launch]` table (#64): which args a Role may set, and how they reach the
 * Agent SDK. The TUI launches (birth, Attach) pass them as written.
 *
 * Follows t3code's `buildClaudeQueryOptions` (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:2616-2650`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md: launch args are parsed into flags, which
 * reach the CLI through the SDK's `extraArgs`, except `--add-dir` and `--plugin-dir`, which the
 * SDK takes as `additionalDirectories` and `plugins` (each repeatable), and
 * `--append-system-prompt`, whose text Claude takes from the SDK's system prompt. Deviations:
 * - Args that collide with regent's flags or the SDK's own are refused when the Role is
 *   validated; t3code strips some (`--permission-mode`) and lets the rest collide.
 * - A flag `extraArgs` cannot carry is refused, as the ticket asks: a short flag (`extraArgs`
 *   writes `--<key>`), a flag set twice other than the repeatable two (`extraArgs` is a map),
 *   and `--append-system-prompt-file` (t3code reads the file at launch).
 */
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { makeRoleLaunch, parseLaunchArgs } from "../harness/roleLaunch.ts";

/** Flags regent's launches set, or that take the process out of regent's hands. */
const RESERVED: ReadonlyArray<string> = [
  // The session: regent picks it, resumes it, and must not lose it.
  "--session-id",
  "--resume",
  "-r",
  "--continue",
  "-c",
  "--fork-session",
  "--resume-session-at",
  "--no-session-persistence",
  "--from-pr",
  "--remote",
  "--teleport",
  // The Thread's settings.
  "--model",
  "--permission-mode",
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--permission-prompt-tool",
  "--setting-sources",
  "--settings",
  "--system-prompt",
  "--system-prompt-file",
  // regent's channel, and the Headless process's protocol.
  "--channels",
  "--dangerously-load-development-channels",
  "--print",
  "-p",
  "--output-format",
  "--input-format",
  "--include-partial-messages",
  "--replay-user-messages",
  "--sdk-url",
  // The Thread's Workspace is regent's.
  "--worktree",
  "-w",
  "--tmux",
  // Print and exit.
  "--help",
  "-h",
  "--version",
  "-v",
];

const REPEATABLE: ReadonlyArray<string> = ["--add-dir", "--plugin-dir"];

export const CLAUDE_ROLE_LAUNCH = makeRoleLaunch({
  harness: "claude",
  reserved: RESERVED,
  unsupported: (flag, repeated) => {
    if (!flag.startsWith("--")) {
      return `"${flag}" has no Agent SDK option, which Headless Claude Threads need. Use its long form.`;
    }
    if (flag === "--append-system-prompt-file") {
      return `"${flag}" has no Agent SDK option, which Headless Claude Threads need. Use --append-system-prompt.`;
    }
    if (repeated && !REPEATABLE.includes(flag)) {
      return `"${flag}" is set twice. The Agent SDK, which Headless Claude Threads use, takes it once.`;
    }
    return undefined;
  },
});

/** The SDK options a Role's args set. */
export interface SdkLaunchOptions {
  readonly extraArgs: Record<string, string | null>;
  readonly additionalDirectories: Array<string>;
  readonly plugins: NonNullable<Options["plugins"]>;
  readonly appendSystemPrompt: string | undefined;
}

/** Maps a Role's args, already checked by `CLAUDE_ROLE_LAUNCH`, onto the SDK's options. */
export const sdkLaunchOptions = (args: ReadonlyArray<string>): SdkLaunchOptions => {
  const options: SdkLaunchOptions = {
    extraArgs: {},
    additionalDirectories: [],
    plugins: [],
    appendSystemPrompt: undefined,
  };
  const parsed = parseLaunchArgs(args);
  if ("problem" in parsed) return options;
  let appendSystemPrompt: string | undefined;
  for (const { flag, value } of parsed.flags) {
    if (flag === "--add-dir" && value !== null) options.additionalDirectories.push(value);
    else if (flag === "--plugin-dir" && value !== null) {
      options.plugins.push({ type: "local", path: value });
    } else if (flag === "--append-system-prompt" && value !== null) appendSystemPrompt = value;
    else options.extraArgs[flag.slice(2)] = value;
  }
  return { ...options, appendSystemPrompt };
};
