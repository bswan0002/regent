/**
 * The live check of what each harness makes of a selected skill (#900): the real driver sends one,
 * and the test reads what the harness's stream and its saved history then say of the delivery.
 * Opt-in: `vp run test:live` (see `liveFixture.ts`).
 *
 * The skill is one of the test's own, in a temp folder outside git, and answers with a fixed word
 * and its arguments, so the reply proves that the harness loaded it. Each driver runs with no
 * daemon, as in the delivery evidence tests. A harness with no model to run is skipped.
 *
 * What survives each path, as of 2026-12-14:
 * - pi 1.10: the expanded block, in the live echo, the cleared queue and the session file, and the
 *   message's creation time, which the echo and the file share. The echo proves the skill loaded.
 * - Claude Code 2.1.346: regent's message uuid. A skill sent as a steer waits for its own turn. Its
 *   stream does not say that a skill loaded.
 * - Codex 0.177.3: regent's client id. `turn/steer` accepts a skill and never loads it, so a steer
 *   goes as text. Its notifications do not say that a skill loaded.
 * - OpenCode 2.5.1: regent's prompt metadata. A skill it does not have is a refusal.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives real harnesses in a temp folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeClaudeDriver } from "../src/claude/ClaudeDriver.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import { makeCodexDriver } from "../src/codex/CodexDriver.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { scrubbedEnv } from "../src/env.ts";
import type { HarnessDefinition } from "../src/harness/HarnessDefinition.ts";
import type { HeadlessDriver, PromptInput } from "../src/headless/Driver.ts";
import { OPENCODE_HARNESS } from "../src/opencode/harness.ts";
import { startOpenCodeServer } from "../src/opencode/server.ts";
import { makeOpenCodeDriver } from "../src/opencode/OpenCodeDriver.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { makePiDriver } from "../src/pi/PiDriver.ts";
import { delivering, watchEvents } from "./driverContract.ts";
import { CLAUDE_MODEL, LIVE, piDefaultModel, SCENARIO_TIMEOUT } from "./liveFixture.ts";

const BODY = "Reply with just the word PROBED followed by the arguments, and nothing else.";
const NO_MODEL = ["credentials", "usage-limit", "billing"];

interface Case {
  readonly name: string;
  readonly definition: HarnessDefinition;
  readonly driver: () => HeadlessDriver;
  readonly model: () => string | undefined;
  /** Where the harness looks for a folder's own skills. */
  readonly skills: string;
  readonly launchArgs?: ReadonlyArray<string>;
  /** The text the driver records as sent. */
  readonly sent: string;
  readonly steerSent: string;
  /** Whether its stream proves that the skill loaded. */
  readonly confirms: boolean;
  /** How its saved history shows regent's two prompts: not at all where it knows them by id. */
  readonly history: ReadonlyArray<string>;
}

const CASES: ReadonlyArray<Case> = [
  {
    name: "pi",
    definition: PI_HARNESS,
    driver: () => makePiDriver(),
    model: piDefaultModel,
    skills: ".pi/skills",
    launchArgs: ["--no-extensions", "--skill", ".pi/skills"],
    sent: "/skill:probe alpha beta",
    steerSent: "/skill:probe gamma",
    confirms: true,
    history: ["/skill:probe alpha beta", "/skill:probe gamma"],
  },
  {
    name: "Claude",
    definition: CLAUDE_HARNESS,
    driver: () =>
      makeClaudeDriver({
        claudePath: NodeChildProcess.execFileSync("which", ["claude"], { encoding: "utf8" }).trim(),
      }),
    model: () => CLAUDE_MODEL,
    skills: ".claude/skills",
    sent: "/probe alpha beta",
    steerSent: "/probe gamma",
    confirms: false,
    history: [],
  },
  {
    name: "Codex",
    definition: CODEX_HARNESS,
    driver: () => makeCodexDriver(),
    model: () => "gpt-6-luna",
    skills: ".agents/skills",
    sent: "$probe alpha beta",
    steerSent: "@probe gamma",
    confirms: false,
    history: [],
  },
  {
    name: "OpenCode",
    definition: OPENCODE_HARNESS,
    driver: () => makeOpenCodeDriver(),
    model: () => process.env["REGENT_LIVE_OPENCODE_MODEL"],
    skills: ".opencode/skills",
    sent: "@probe alpha beta",
    steerSent: "@probe gamma",
    confirms: false,
    history: [],
  },
];

/** Deletes the session a case made. Codex keeps its own, as in its other live cases. */
const forget = (name: string, cwd: string, sessionRef: string, env: Record<string, string>) =>
  name === "OpenCode"
    ? Effect.scoped(
        startOpenCodeServer({ command: "opencode", args: [], cwd, env, config: "{}" }).pipe(
          Effect.flatMap((server) => server.request("DELETE", `/api/session/${sessionRef}`)),
        ),
      ).pipe(Effect.ignore)
    : Effect.sync(() => {
        if (name === "pi") NodeFS.rmSync(sessionRef, { force: true });
        if (name === "Claude") {
          NodeFS.rmSync(claudeTranscriptPath(env, cwd, sessionRef), { force: true });
        }
      });

describe.skipIf(!LIVE)("a selected skill, live", () => {
  const scenario = (at: Case) =>
    Effect.gen(function* () {
      const cwd = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgs-")));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true })),
      );
      const folder = NodePath.join(cwd, at.skills, "probe");
      NodeFS.mkdirSync(folder, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(folder, "SKILL.md"),
        `---\nname: probe\ndescription: A probe\n---\n${BODY}\n`,
      );
      const env = scrubbedEnv(process.env) as Record<string, string>;
      const running = yield* at.driver().start({
        threadId: "thread-live",
        cwd,
        model: at.model(),
        permissionMode: "bypassPermissions",
        sessionRef: undefined,
        mustResume: false,
        launchArgs: at.launchArgs ?? [],
        env,
      });
      const { sessionRef } = running;
      yield* Effect.addFinalizer(() => forget(at.name, cwd, sessionRef, env));
      const events = yield* watchEvents(running);
      const sent: Array<string> = [];
      const asking = (args: string): PromptInput => ({
        ...delivering(`@probe ${args}`, undefined, { name: "probe", args }),
        handOver: (text) => Effect.sync(() => void sent.push(text)),
      });

      const first = asking("alpha beta");
      yield* running.prompt(first);
      yield* events.next("turn-started");
      const steer = asking("gamma");
      yield* running.steer(steer);
      const ended = yield* events.next("turn-ended");
      if (ended.outcome === "failed" && NO_MODEL.includes(ended.failure?.class ?? "")) {
        yield* running.stop;
        return ended.failure?.label ?? "no model";
      }
      expect(ended.outcome).toBe("completed");
      expect(sent).toEqual([at.sent, at.steerSent]);
      // A steer its turn did not take runs as a turn of its own.
      if (at.name === "Claude") yield* events.next("turn-ended");
      yield* running.stop;

      const all = yield* events.all;
      const replies = all.flatMap((event) =>
        event.type === "activity" && event.activity.kind === "text" ? [event.activity.text] : [],
      );
      // OpenCode can take the steer before the model answers, and then answers both at once.
      expect(replies.join("\n")).toMatch(/PROBED:? (alpha beta|gamma)/);
      const evidence = all.filter((event) => event.type === "input-evidence");
      expect(evidence.map(({ deliveryId, skillLoaded }) => [deliveryId, skillLoaded])).toEqual(
        at.confirms
          ? [
              [first.deliveryId, "probe"],
              [steer.deliveryId, "probe"],
            ]
          : [],
      );

      const { items } = yield* at.definition.history!({ sessionRef, cwd, env });
      const prompts = items.filter((item) => item.kind === "user");
      expect(prompts.map((item) => item.text)).toEqual(at.history);
      if (at.confirms) {
        expect(prompts.map((item) => item.inputId)).toEqual(evidence.map((event) => event.inputId));
      }
      expect(JSON.stringify(items.map((item) => item.text))).not.toContain(BODY);
      return undefined;
    }).pipe(Effect.scoped);

  it.live.each(CASES.map((at) => [at.name, at] as const))(
    "reaches %s as its own, with the delivery still known",
    ([, at], ctx) =>
      scenario(at).pipe(
        Effect.map((unavailable) =>
          ctx.skip(unavailable !== undefined, `No model can run here (${unavailable})`),
        ),
      ),
    SCENARIO_TIMEOUT,
  );
});
