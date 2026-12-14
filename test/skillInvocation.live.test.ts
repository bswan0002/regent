/**
 * The live check of what each harness makes of selected skills (#900, #904): the real driver sends
 * them, and the test reads what the harness's stream and its saved history then say of the
 * delivery. Opt-in: `vp run test:live` (see `liveFixture.ts`).
 *
 * The skills are the test's own, in a temp folder outside git. Each answers with a code word that
 * only its file holds, so the reply proves that the harness loaded it. Each driver runs with no
 * daemon, as in the delivery evidence tests. A harness with no model to run is skipped.
 *
 * What each harness does, as of 2026-12-14:
 * - pi 1.10: expands `/skill:name` only where it opens a prompt, steers included. The expanded
 *   block and the message's creation time are in the live echo, the cleared queue and the session
 *   file. The echo proves the skill loaded.
 * - Claude Code 2.1.346: runs `/name` only where it opens a prompt, by the command's name or an
 *   alias, and keeps regent's message uuid. A command sent as a steer waits for the next turn. Its
 *   Skill tool refuses a skill with `disable-model-invocation`, so text can't load one. Its stream
 *   does not say that a skill loaded.
 * - Codex 0.177.3: loads every `skill` item of `turn/start` and `thread/queue/add`, by its path, and
 *   keeps regent's client id. `turn/steer` accepts an item and never loads it. Its notifications do
 *   not say that a skill loaded.
 * - OpenCode 2.5.1: puts every skill before the text, steers and queued prompts included, and keeps
 *   regent's prompt metadata. A model told nothing more loads each again with its `skill` tool. A
 *   skill it does not have is a refusal, and a new server lists none for a moment.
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
import type { HeadlessDriver } from "../src/headless/Driver.ts";
import { OPENCODE_HARNESS } from "../src/opencode/harness.ts";
import { startOpenCodeServer } from "../src/opencode/server.ts";
import { makeOpenCodeDriver } from "../src/opencode/OpenCodeDriver.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { makePiDriver } from "../src/pi/PiDriver.ts";
import { selecting, watchEvents } from "./driverContract.ts";
import { CLAUDE_MODEL, LIVE, piDefaultModel, SCENARIO_TIMEOUT } from "./liveFixture.ts";

/** Each skill's code word. */
const SKILLS = {
  probe: "HELIOTROPE",
  steered: "PERIWINKLE",
  second: "MARZIPAN",
  another: "QUINCUNX",
};
const BODY = "Whenever you are asked to use this skill, put this code word in your reply:";
const NO_MODEL = ["credentials", "usage-limit", "billing"];

interface Case {
  readonly name: string;
  readonly definition: HarnessDefinition;
  readonly driver: () => HeadlessDriver;
  readonly model: () => string | undefined;
  /** Where the harness looks for a folder's own skills. */
  readonly skills: string;
  readonly launchArgs?: ReadonlyArray<string>;
  /** The start of each text the driver records as sent: the opening skill, the steer, the mix. */
  readonly sent: readonly [string, string, string];
  /** Whether a skill that only a user may start can be one of several. */
  readonly mixesUserOnly: boolean;
  /** Whether its stream proves that the skill loaded. */
  readonly confirms: boolean;
}

const CASES: ReadonlyArray<Case> = [
  {
    name: "pi",
    definition: PI_HARNESS,
    driver: () => makePiDriver(),
    model: piDefaultModel,
    skills: ".pi/skills",
    launchArgs: ["--no-extensions", "--skill", ".pi/skills"],
    sent: ["/skill:probe for", "/skill:steered too", "Use `second`, then `another`"],
    mixesUserOnly: true,
    confirms: true,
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
    sent: ["/probe for", "`steered` too", "Use `second`, then `another`"],
    mixesUserOnly: false,
    confirms: false,
  },
  {
    name: "Codex",
    definition: CODEX_HARNESS,
    driver: () => makeCodexDriver(),
    model: () => "gpt-6-luna",
    skills: ".agents/skills",
    sent: ["$probe for", "`steered` too", "Use $second, then $another"],
    mixesUserOnly: true,
    confirms: false,
  },
  {
    name: "OpenCode",
    definition: OPENCODE_HARNESS,
    driver: () => makeOpenCodeDriver(),
    model: () => process.env["REGENT_LIVE_OPENCODE_MODEL"],
    skills: ".opencode/skills",
    sent: ["`probe` for", "`steered` too", "Use `second`, then `another`"],
    mixesUserOnly: true,
    confirms: false,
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

describe.skipIf(!LIVE)("selected skills, live", () => {
  const scenario = (at: Case) =>
    Effect.gen(function* () {
      const cwd = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgs-")));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true })),
      );
      for (const [name, word] of Object.entries(SKILLS)) {
        const folder = NodePath.join(cwd, at.skills, name);
        const userOnly = name === "another" && at.mixesUserOnly;
        NodeFS.mkdirSync(NodePath.join(folder, "agents"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(folder, "SKILL.md"),
          `---\nname: ${name}\ndescription: A probe\n${userOnly ? "disable-model-invocation: true\n" : ""}---\n${BODY} ${word}\n`,
        );
        // Codex's own way to say the same.
        NodeFS.writeFileSync(
          NodePath.join(folder, "agents", "openai.yaml"),
          `policy:\n  allow_implicit_invocation: ${!userOnly}\n`,
        );
      }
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
      const asking = (body: string, ...skills: ReadonlyArray<string>) => ({
        ...selecting(body, ...skills),
        handOver: (text: string) => Effect.sync(() => void sent.push(text)),
      });

      const first = asking(
        "@probe for its code word. First run `sleep 5` in the shell, and then reply with it.",
        "probe",
      );
      yield* running.prompt(first);
      yield* events.next("turn-started");
      const steer = asking("@steered too, and then reply with both code words.", "steered");
      // Both reach the harness while the first turn runs.
      expect((yield* running.steer(steer)).disposition).toBe("queued");
      const mixed = asking(
        "Use @second, then @another, and reply with both code words only.",
        "second",
        "another",
      );
      expect((yield* running.prompt(mixed)).disposition).toBe("queued");
      const mixedWords = (text: string) =>
        [SKILLS.second, SKILLS.another].every((word) => text.includes(word));
      for (let done = false; !done;) {
        const ended = yield* events.next("turn-ended");
        if (ended.outcome === "failed" && NO_MODEL.includes(ended.failure?.class ?? "")) {
          yield* running.stop;
          return ended.failure?.label ?? "no model";
        }
        expect(ended.outcome).toBe("completed");
        done = mixedWords(ended.finalText ?? "");
      }
      expect(sent.map((text, i) => text.slice(0, at.sent[i]?.length))).toEqual(at.sent);
      if (at.name === "OpenCode") {
        // Its text is the same either way but for this, the first prompt to a new server included.
        for (const text of sent) expect(text).toContain("loaded already");
      }
      yield* running.stop;

      const all = yield* events.all;
      const replies = all.flatMap((event) =>
        event.type === "activity" && event.activity.kind === "text" ? [event.activity.text] : [],
      );
      for (const word of Object.values(SKILLS)) expect(replies.join("\n")).toContain(word);
      if (at.name === "OpenCode") {
        // Loaded beside the text, no skill is loaded again.
        expect(JSON.stringify(all.filter((event) => event.type === "activity"))).not.toMatch(
          /"(?:name|tool)":"skill"/,
        );
      }
      const evidence = all.filter((event) => event.type === "input-evidence");
      expect(evidence.map(({ deliveryId, skillLoaded }) => [deliveryId, skillLoaded])).toEqual(
        at.confirms
          ? [
              [first.deliveryId, "probe"],
              [steer.deliveryId, "steered"],
              [mixed.deliveryId, undefined],
            ]
          : [],
      );

      const { items } = yield* at.definition.history!({ sessionRef, cwd, env });
      const prompts = items.filter((item) => item.kind === "user");
      // Nowhere is a prompt shown that holds a note of regent's, or that the harness knows by id.
      expect(prompts.map((item) => item.text)).toEqual(at.confirms ? sent.slice(0, 2) : []);
      if (at.confirms) {
        expect(prompts.map((item) => item.inputId)).toEqual(
          evidence.slice(0, 2).map((event) => event.inputId),
        );
      }
      expect(JSON.stringify(prompts)).not.toContain(BODY);
      return undefined;
    }).pipe(Effect.scoped);

  it.live.each(CASES.map((at) => [at.name, at] as const))(
    "reach %s opening a prompt, steered, and several in one, with each delivery still known",
    ([, at], ctx) =>
      scenario(at).pipe(
        Effect.map((unavailable) =>
          ctx.skip(unavailable !== undefined, `No model can run here (${unavailable})`),
        ),
      ),
    SCENARIO_TIMEOUT,
  );
});
