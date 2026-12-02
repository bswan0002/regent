/** Codex's entry in the Harness registry (ADR-0010, ADR-0012). */
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { codexChecks } from "./doctor.ts";
import { buildAttachArgs, CODEX_ROLE_LAUNCH } from "./launch.ts";

/** Where Codex is on this machine. */
export interface CodexHarnessOptions {
  /** The `codex` CLI. Defaults to `codex` on PATH. */
  readonly command?: string;
}

export const makeCodexHarness = (options: CodexHarnessOptions = {}): HarnessDefinition => {
  const command = options.command ?? "codex";
  return {
    name: "codex",
    loadDriver: () =>
      import("./CodexDriver.ts").then((module) => module.makeCodexDriver({ command })),
    // The app-server's own events report every turn, Ben's from an attached TUI included.
    turnLedger: "driver",
    // A thread born in app-server loses nothing a TUI would give it (Codex spike, Q5 #3).
    born: { supported: ["headless"], default: "headless" },
    birthCommand: undefined,
    // An attached TUI is a client of the app-server the Driver drives (ADR-0012).
    attach: {
      style: "shared",
      // The shared process makes the session (`headless.serve`).
      newSessionRef: undefined,
      command: (spec) => ({ command, args: buildAttachArgs(spec) }),
    },
    // regent reads no Codex rollout: the TUI shares the process, whose events say it all.
    transcript: undefined,
    // Each mode maps to an approval policy, sandbox, and reviewer (`./policy.ts`).
    enforcesPermissionModes: true,
    steersWhileAttached: true,
    subagentTool: undefined,
    // The Driver sends regent's instructions as the thread's developer instructions.
    contextReinjection: "driver",
    roleLaunch: CODEX_ROLE_LAUNCH,
    doctor: { checks: codexChecks },
  };
};

export const CODEX_HARNESS: HarnessDefinition = makeCodexHarness();
