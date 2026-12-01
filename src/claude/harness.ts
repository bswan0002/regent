/** Claude Code's entry in the Harness registry (ADR-0010). */
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { claudeChecks, claudeTrustChecks } from "./doctor.ts";
import { CLAUDE_ROLE_LAUNCH } from "./launchArgs.ts";

export const CLAUDE_HARNESS: HarnessDefinition = {
  name: "claude",
  loadDriver: () => import("./ClaudeDriver.ts").then((module) => module.makeClaudeDriver()),
  // A session born in a hidden TUI keeps Claude Code's interactive prompt and tools for life
  // (#1, story 26; #11).
  born: { supported: ["tui", "headless"], default: "tui" },
  enforcesPermissionModes: true,
  // Its channel cannot steer or interrupt a running turn, so those queue while Attached.
  steersWhileAttached: false,
  subagentTool: "Agent",
  contextReinjection: "hook",
  roleLaunch: CLAUDE_ROLE_LAUNCH,
  doctor: { checks: claudeChecks, projectChecks: claudeTrustChecks },
};
