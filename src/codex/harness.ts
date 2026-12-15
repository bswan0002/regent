/** Codex's entry in the harness registry (ADR-0010, ADR-0012). */
import * as Effect from "effect/Effect";
import type { AppServerFactory } from "./CodexDriver.ts";
import { configDirAccount } from "../harness/account.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { historyReader } from "../harness/history.ts";
import { codexChecks } from "./doctor.ts";
import { buildAttachArgs, CODEX_ROLE_LAUNCH } from "./launch.ts";

/** Where Codex is on this machine. */
export interface CodexHarnessOptions {
  /** The `codex` CLI. Defaults to `codex` on PATH. */
  readonly command?: string;
  /** Starts the app-server the evidence and skill readers ask. Defaults to `codex app-server`. */
  readonly appServer?: AppServerFactory;
}

export const makeCodexHarness = (options: CodexHarnessOptions = {}): HarnessDefinition => {
  const command = options.command ?? "codex";
  return {
    name: "codex",
    // Codex's levels differ by model, and regent reads no model catalogue, so any word passes
    // through to `model_reasoning_effort` and each `turn/start`'s `effort`.
    effort: { levels: undefined, launchFlags: [] },
    loadDriver: () =>
      import("./CodexDriver.ts").then((module) => module.makeCodexDriver({ command })),
    // The app-server's own events report every turn, the user's from an attached TUI included.
    turnLedger: "driver",
    history: historyReader((spec, before) =>
      import("./history.ts").then((module) => module.readHistory(spec, before)),
    ),
    // An attached TUI is a client of the app-server the driver drives (ADR-0012).
    attach: {
      style: "shared",
      // The shared process makes the session (`headless.serve`).
      newSessionRef: undefined,
      command: (spec) => ({ command, args: buildAttachArgs(spec) }),
    },
    // The shared process reports every turn. No separate recovery probe.
    transcript: undefined,
    // Codex's queue and turns, by the id regent gives each prompt (#416). Loaded on demand, as
    // the driver is: the reader runs an app-server.
    evidence: (spec) =>
      Effect.promise(() => import("./evidence.ts")).pipe(
        Effect.flatMap((module) =>
          module.codexEvidence({
            command,
            ...(options.appServer === undefined ? {} : { appServer: options.appServer }),
          })(spec),
        ),
      ),
    sendCheckpoint: undefined,
    skills: (spec) =>
      Effect.promise(() => import("./skills.ts")).pipe(
        Effect.flatMap((module) =>
          module.codexSkills({
            command,
            ...(options.appServer === undefined ? {} : { appServer: options.appServer }),
          })(spec),
        ),
      ),
    // Each mode maps to an approval policy, sandbox, and reviewer (`./policy.ts`).
    enforcesPermissionModes: true,
    steersWhileAttached: true,
    subagentTool: undefined,
    // The driver sends regent's instructions as the thread's developer instructions.
    contextReinjection: "driver",
    roleInstructions: "session",
    // Codex sets the calling thread in every model shell (and its root session beside it).
    shellSession: { proof: "CODEX_THREAD_ID", marks: ["CODEX_THREAD_ID", "CODEX_SESSION_ID"] },
    roleLaunch: CODEX_ROLE_LAUNCH,
    // Attached and headless share one app-server, so one login (#418, story 33).
    account: configDirAccount("codex", "CODEX_HOME", ".codex"),
    doctor: { checks: codexChecks },
  };
};

export const CODEX_HARNESS: HarnessDefinition = makeCodexHarness();
