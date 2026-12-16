/** OpenCode's entry in the harness registry (ADR-0010, ADR-0022). */
import * as Effect from "effect/Effect";
import { normalizeDirectory } from "../harness/account.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { historyReader } from "../harness/history.ts";
import { openCodeChecks } from "./doctor.ts";
import { buildAttachArgs, OPENCODE_ROLE_LAUNCH } from "./launch.ts";
import type { OpenCodeServerFactory } from "./OpenCodeDriver.ts";
import { OPENCODE_SUBAGENT_TOOL } from "./policy.ts";

/** Where OpenCode is on this machine. */
export interface OpenCodeHarnessOptions {
  /** The `opencode` CLI. Defaults to `opencode` on PATH. */
  readonly command?: string;
  /** Starts the server the evidence and skill readers ask. Defaults to `opencode serve`. */
  readonly server?: OpenCodeServerFactory;
}

export const makeOpenCodeHarness = (options: OpenCodeHarnessOptions = {}): HarnessDefinition => {
  const command = options.command ?? "opencode";
  return {
    name: "opencode",
    loadDriver: () =>
      import("./OpenCodeDriver.ts").then((module) => module.makeOpenCodeDriver({ command })),
    // The server's own events report every turn, the user's from an attached TUI included.
    turnLedger: "driver",
    history: historyReader((spec, before) =>
      import("./history.ts").then((module) => module.readHistory(spec, before)),
    ),
    // An attached TUI is a client of the server the driver drives (ADR-0022).
    attach: {
      style: "shared",
      // The shared process makes the session.
      newSessionRef: undefined,
      command: (spec) => ({ command, args: buildAttachArgs(spec) }),
    },
    // The shared process reports every turn. No separate recovery probe.
    transcript: undefined,
    // The session's inbox and messages, by the ref each regent prompt carries. Loaded on demand,
    // as the driver is: the reader runs a server.
    evidence: (spec) =>
      Effect.promise(() => import("./evidence.ts")).pipe(
        Effect.flatMap((module) =>
          module.openCodeEvidence({
            command,
            ...(options.server === undefined ? {} : { server: options.server }),
          })(spec),
        ),
      ),
    sendCheckpoint: undefined,
    skills: (spec) =>
      Effect.promise(() => import("./skills.ts")).pipe(
        Effect.flatMap((module) =>
          module.openCodeSkills({
            command,
            ...(options.server === undefined ? {} : { server: options.server }),
          })(spec),
        ),
      ),
    // Each mode maps to the session's permission rules (`./policy.ts`).
    enforcesPermissionModes: true,
    steersWhileAttached: true,
    // OpenCode's own subagents run through its `subagent` tool.
    subagentTool: OPENCODE_SUBAGENT_TOOL,
    // The driver sends regent's context back with the next prompt after a compaction.
    contextReinjection: "driver",
    // The driver puts an edited role in the running session's instructions entry (#848).
    roleInstructions: "live",
    // The driver sets the session in each session's shells (`session.environment`). OpenCode marks
    // its own shells with `OPENCODE_TERMINAL`.
    shellSession: {
      proof: "REGENT_OPENCODE_SESSION",
      marks: ["REGENT_OPENCODE_SESSION", "OPENCODE_TERMINAL"],
    },
    roleLaunch: OPENCODE_ROLE_LAUNCH,
    // The effort is the session model's variant, which differs by model, so any level passes
    // through. The session holds it, so an attached TUI runs at it with no flag of its own.
    effort: { levels: undefined, launchFlags: [] },
    // OpenCode keeps its credentials in its data directory, which attached and headless share.
    account: (launch) =>
      `opencode:${normalizeDirectory(
        `${(launch.env["XDG_DATA_HOME"] || "~/.local/share").replace(/\/$/, "")}/opencode`,
        launch.env,
      )}`,
    doctor: { checks: openCodeChecks },
  };
};

export const OPENCODE_HARNESS: HarnessDefinition = makeOpenCodeHarness();
