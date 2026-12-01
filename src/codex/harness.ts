/** Codex's entry in the Harness registry (ADR-0010, ADR-0012). */
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { codexChecks } from "./doctor.ts";
import { CODEX_ROLE_LAUNCH } from "./launch.ts";

export const CODEX_HARNESS: HarnessDefinition = {
  name: "codex",
  loadDriver: () => import("./CodexDriver.ts").then((module) => module.makeCodexDriver()),
  // A thread born in app-server loses nothing a TUI would give it (Codex spike, Q5 #3).
  born: { supported: ["headless"], default: "headless" },
  // Each mode maps to an approval policy, sandbox, and reviewer (`./policy.ts`).
  enforcesPermissionModes: true,
  // An attached TUI is a client of the app-server the Driver drives (ADR-0012).
  steersWhileAttached: true,
  subagentTool: undefined,
  // The Driver sends regent's instructions as the thread's developer instructions.
  contextReinjection: "driver",
  roleLaunch: CODEX_ROLE_LAUNCH,
  doctor: { checks: codexChecks },
};
