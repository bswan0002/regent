/** Claude Code's entry in the Harness registry (ADR-0010). */
import * as Effect from "effect/Effect";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { transcriptTip } from "../headless/transcriptTip.ts";
import { claudeChecks, claudeTrustChecks } from "./doctor.ts";
import { ADAPTER_PLUGIN_DIR, attachArgv, birthArgv, findClaude, noClaude } from "./launch.ts";
import { CLAUDE_ROLE_LAUNCH } from "./launchArgs.ts";
import { claudeTranscriptPath, isClaudePrompt, transcriptFacts } from "./transcript.ts";

/** Where Claude Code is on this machine. Each defaults to how Ben's install finds it. */
export interface ClaudeHarnessOptions {
  /** The `claude` executable on a launch's PATH, if there is one. */
  readonly findClaude?: typeof findClaude;
  /** Where a session's transcript is. Defaults to Claude Code's own layout. */
  readonly transcriptPath?: typeof claudeTranscriptPath;
}

export const makeClaudeHarness = (options: ClaudeHarnessOptions = {}): HarnessDefinition => {
  const transcriptPath = options.transcriptPath ?? claudeTranscriptPath;
  const find = options.findClaude ?? findClaude;
  return {
    name: "claude",
    loadDriver: () => import("./ClaudeDriver.ts").then((module) => module.makeClaudeDriver()),
    // The Adapter plugin's hooks, loaded into every session regent starts, so the same ledger
    // serves Headless and Attached sessions (ADR-0007).
    turnLedger: "hooks",
    // A session born in a hidden TUI keeps Claude Code's interactive prompt and tools for life
    // (#1, story 26; #11).
    born: { supported: ["tui", "headless"], default: "tui" },
    birthCommand: (spec) =>
      Effect.suspend(() => {
        const claude = find(spec.env);
        if (claude === undefined) return Effect.fail(noClaude("be born in a hidden TUI"));
        return Effect.succeed({
          argv: birthArgv({ claude, pluginDir: ADAPTER_PLUGIN_DIR, spec }),
          transcriptPath: transcriptPath(spec.env, spec.cwd, spec.sessionId),
        });
      }),
    attach: {
      style: "handoff",
      // `--session-id` creates the session under a UUID regent picks.
      newSessionRef: (spec) => spec.id,
      // The wrapper runs it with regent's launch env, whose PATH finds the installed `claude`.
      command: (spec) => ({ command: "claude", args: attachArgv({ spec }) }),
    },
    transcript: {
      tip: (spec) =>
        Effect.sync(() =>
          transcriptTip(transcriptPath(spec.env, spec.cwd, spec.sessionRef), isClaudePrompt),
        ),
      endedByBen: (spec) =>
        Effect.sync(
          () =>
            transcriptFacts(transcriptPath(spec.env, spec.cwd, spec.sessionRef)).userInterrupted,
        ),
    },
    enforcesPermissionModes: true,
    // Its channel cannot steer or interrupt a running turn, so those queue while Attached.
    steersWhileAttached: false,
    subagentTool: "Agent",
    contextReinjection: "hook",
    roleLaunch: CLAUDE_ROLE_LAUNCH,
    doctor: { checks: claudeChecks, projectChecks: claudeTrustChecks },
  };
};

export const CLAUDE_HARNESS: HarnessDefinition = makeClaudeHarness();
