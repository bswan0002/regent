/** pi's entry in the harness registry (ADR-0010). */
import * as Effect from "effect/Effect";
import { normalizeDirectory } from "../harness/account.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { historyReader } from "../harness/history.ts";
import { lastEntry, transcriptTip } from "../headless/transcriptTip.ts";
import { piChecks } from "./doctor.ts";
import { DriverError } from "../headless/Driver.ts";
import { piEvidence } from "./evidence.ts";
import { piAttachedEvidence, piSessionCheckpoint } from "./receipts.ts";
import { buildPiAttachLaunch, PI_ADAPTER_EXTENSION, PI_ROLE_LAUNCH } from "./launch.ts";
import { flagValue, newPiSessionFile } from "./sessionFile.ts";

export interface PiHarnessOptions {
  /**
   * The adapter extension an attached TUI loads. Defaults to the repo's. `null`: none, as on a
   * test machine whose `pi` never runs.
   */
  readonly extensionPath?: string | null;
  /** Names a new session's file. Defaults to where pi would put it (`./sessionFile.ts`). */
  readonly newSessionFile?: typeof newPiSessionFile;
}

export const makePiHarness = (options: PiHarnessOptions = {}): HarnessDefinition => {
  const extensionPath =
    options.extensionPath === undefined
      ? PI_ADAPTER_EXTENSION
      : (options.extensionPath ?? undefined);
  const newSessionFile = options.newSessionFile ?? newPiSessionFile;
  return {
    name: "pi",
    // pi's thinking levels, passed as `--thinking`, which beats a `provider/id:level` model suffix.
    effort: {
      levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      launchFlags: ["--thinking"],
    },
    loadDriver: () => import("./PiDriver.ts").then((module) => module.makePiDriver()),
    // RPC events report every turn.
    turnLedger: "driver",
    history: historyReader((spec, before) =>
      import("./history.ts").then((module) => module.readHistory(spec, before)),
    ),
    attach: {
      style: "handoff",
      // `--session` on a file that does not exist starts a new session there (#215).
      newSessionRef: newSessionFile,
      // The user's normal launcher.
      command: (spec) => ({
        command: "pi",
        args: buildPiAttachLaunch({
          sessionPath: spec.sessionRef,
          model: spec.model,
          effort: spec.effort,
          launchArgs: spec.launchArgs,
          ...(extensionPath === undefined ? {} : { extensionPath }),
        }),
      }),
    },
    // pi's session file is its transcript.
    transcript: {
      // A prompt is a `message` entry from the user.
      tip: (spec) =>
        Effect.sync(() =>
          transcriptTip(
            spec.sessionRef,
            (entry) =>
              entry["type"] === "message" &&
              (entry["message"] as { readonly role?: unknown } | undefined)?.role === "user",
          ),
        ),
      // Esc ends the turn with an assistant message pi records as `aborted`.
      endedByHuman: (spec) =>
        Effect.sync(() => {
          const last = lastEntry(spec.sessionRef, (entry) => entry["type"] === "message");
          const message = last?.["message"] as
            | { readonly role?: unknown; readonly stopReason?: unknown }
            | undefined;
          return message?.role === "assistant" && message.stopReason === "aborted";
        }),
    },
    evidence: (spec) =>
      (spec.mode === "headless"
        ? Effect.sync(() => piEvidence(spec.sessionRef, spec.deliveries))
        : Effect.promise(() => piAttachedEvidence(spec.sessionRef, spec.deliveries))
      ).pipe(
        Effect.filterOrFail(
          (verdicts) => verdicts !== undefined,
          () => new DriverError({ operation: "read the session file", detail: spec.sessionRef }),
        ),
      ),
    // Attached receipts are read from where the session file ended before the send.
    sendCheckpoint: (spec) => Effect.sync(() => piSessionCheckpoint(spec.sessionRef)),
    // Loaded on demand, as the driver is: the reader runs pi.
    skills: (spec) =>
      Effect.promise(() => import("./skills.ts")).pipe(
        Effect.flatMap((module) => module.piSkills()(spec)),
      ),
    // pi has no permission prompts: it records the mode only.
    enforcesPermissionModes: false,
    // The extension steers and stops turns while attached (#1, stories 71-72).
    steersWhileAttached: true,
    subagentTool: undefined,
    contextReinjection: "adapter",
    roleInstructions: "prompt",
    // pi's bash tool (since 0.82.0) deletes the inherited `PI_SESSION_*` and sets its own: the
    // session file, which is the Thread's session ref, and its id. A package's shell tool that
    // replaces bash must do the same, setting `PI_SESSION_FILE` to
    // `ctx.sessionManager.getSessionFile()`, or `regent` in its shells refuses. pi's `!` commands
    // set none.
    shellSession: { proof: "PI_SESSION_FILE", marks: ["PI_SESSION_FILE", "PI_SESSION_ID"] },
    roleLaunch: PI_ROLE_LAUNCH,
    // pi logs in to each model provider separately, under its agent directory (#418, story 32).
    // A model named with no provider, or none yet, leaves the provider unknown.
    account: ({ env, launchArgs, model }) => {
      const agentDir = normalizeDirectory(
        flagValue(launchArgs, "--agent-dir") || env["PI_CODING_AGENT_DIR"] || "~/.pi/agent",
        env,
      );
      const slash = model?.indexOf("/") ?? -1;
      return `pi:${agentDir}:${slash > 0 ? model!.slice(0, slash) : ""}`;
    },
    doctor: { checks: piChecks },
  };
};

export const PI_HARNESS: HarnessDefinition = makePiHarness();
