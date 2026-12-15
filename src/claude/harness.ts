/** Claude Code's entry in the harness registry (ADR-0010). */
// @effect-diagnostics nodeBuiltinImport:off -- A synchronous check that a transcript exists, once per attach.
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import { configDirAccount } from "../harness/account.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import { historyReader } from "../harness/history.ts";
import { transcriptTip } from "../headless/transcriptTip.ts";
import { DriverError } from "../headless/Driver.ts";
import { claudeAttachedEvidence } from "./attachedEvidence.ts";
import { claudeChecks, claudeTrustChecks } from "./doctor.ts";
import { claudeEvidence } from "./evidence.ts";
import { attachArgv } from "./launch.ts";
import { CLAUDE_ROLE_LAUNCH } from "./launchArgs.ts";
import { claudeTranscriptPath, endedTurn, isClaudePrompt, transcriptFacts } from "./transcript.ts";

/** Where Claude Code keeps its files. Defaults to how the user's install lays them out. */
export interface ClaudeHarnessOptions {
  /** Where a session's transcript is. Defaults to Claude Code's own layout. */
  readonly transcriptPath?: typeof claudeTranscriptPath;
}

export const makeClaudeHarness = (options: ClaudeHarnessOptions = {}): HarnessDefinition => {
  const transcriptPath = options.transcriptPath ?? claudeTranscriptPath;
  return {
    name: "claude",
    // Claude Code's own levels. A headless launch passes the Agent SDK's `effort`; an attached one
    // sets `CLAUDE_CODE_EFFORT_LEVEL`, over the role's env, since the variable beats any other
    // source (#808).
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      launchFlags: ["--effort"],
      attachEnv: (effort) => ({ CLAUDE_CODE_EFFORT_LEVEL: effort }),
    },
    loadDriver: () => import("./ClaudeDriver.ts").then((module) => module.makeClaudeDriver()),
    // The adapter plugin's hooks, loaded into every session regent starts, so the same ledger
    // serves headless and attached sessions (ADR-0007).
    turnLedger: "hooks",
    history: historyReader((spec, before) =>
      import("./history.ts").then((module) => module.readHistory(spec, before, transcriptPath)),
    ),
    attach: {
      style: "handoff",
      // `--session-id` creates the session under a UUID regent picks.
      newSessionRef: (spec) => spec.id,
      // A `/clear` writes its new session's transcript before any turn, and `--session-id` on it
      // fails "already in use" (#744).
      sessionExists: (spec) =>
        Effect.sync(() => NodeFS.existsSync(transcriptPath(spec.env, spec.cwd, spec.sessionRef))),
      // The wrapper runs it with regent's launch env, whose PATH finds the installed `claude`.
      command: (spec) => ({ command: "claude", args: attachArgv({ spec }) }),
    },
    transcript: {
      tip: (spec) =>
        Effect.sync(() =>
          transcriptTip(transcriptPath(spec.env, spec.cwd, spec.sessionRef), isClaudePrompt),
        ),
      endedByHuman: (spec) =>
        Effect.sync(
          () =>
            transcriptFacts(transcriptPath(spec.env, spec.cwd, spec.sessionRef)).userInterrupted,
        ),
      endedTurn: (spec, promptId) =>
        Effect.sync(() => {
          const turn = endedTurn(transcriptPath(spec.env, spec.cwd, spec.sessionRef), promptId);
          if (turn === undefined) return undefined;
          // Only `human` is the user typing (amendment 7 of #1).
          const { origin, ...rest } = turn;
          return origin === undefined ? rest : { ...rest, typedByHuman: origin === "human" };
        }),
    },
    // Headless prompts carry the uuid regent derives from the delivery (#415). Attached Claude's
    // are channel pushes, which carry none, so their stored text is the match (#414).
    evidence: (spec) =>
      Effect.suspend(() => {
        const path = transcriptPath(spec.env, spec.cwd, spec.sessionRef);
        const verdicts =
          spec.mode === "headless"
            ? claudeEvidence(path, spec.deliveries)
            : claudeAttachedEvidence(path, spec.deliveries, { live: spec.live === true });
        return verdicts === undefined
          ? Effect.fail(new DriverError({ operation: "read the transcript", detail: path }))
          : Effect.succeed(verdicts);
      }),
    // Loaded on demand, as the driver is: the reader runs Claude Code.
    sendCheckpoint: undefined,
    skills: (spec) =>
      Effect.promise(() => import("./skills.ts")).pipe(
        Effect.flatMap((module) => module.claudeSkills()(spec)),
      ),
    enforcesPermissionModes: true,
    // Its channel cannot steer or interrupt a running turn, so those queue while attached.
    steersWhileAttached: false,
    subagentTool: "Agent",
    contextReinjection: "hook",
    roleInstructions: "prompt",
    // Claude Code sets it in its tools' env, and gives a nested `claude` its own.
    shellSession: { proof: "CLAUDE_CODE_SESSION_ID", marks: ["CLAUDE_CODE_SESSION_ID"] },
    roleLaunch: CLAUDE_ROLE_LAUNCH,
    account: configDirAccount("claude", "CLAUDE_CONFIG_DIR", ".claude"),
    doctor: { checks: claudeChecks, projectChecks: claudeTrustChecks },
  };
};

export const CLAUDE_HARNESS: HarnessDefinition = makeClaudeHarness();
