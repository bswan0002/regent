/** pi's entry in the Harness registry (ADR-0010). */
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { piChecks } from "./doctor.ts";
import { PI_ROLE_LAUNCH } from "./launch.ts";

export const PI_HARNESS: HarnessDefinition = {
  name: "pi",
  loadDriver: () => import("./PiDriver.ts").then((module) => module.makePiDriver()),
  // pi is always born in RPC mode (#1, story 32).
  born: { supported: ["headless"], default: "headless" },
  // pi has no permission prompts: it records the mode only.
  enforcesPermissionModes: false,
  // The extension steers and stops turns while Attached (#1, stories 71-72).
  steersWhileAttached: true,
  subagentTool: undefined,
  contextReinjection: "adapter",
  roleLaunch: PI_ROLE_LAUNCH,
  doctor: { checks: piChecks },
};
