/**
 * The live check that each real harness lists a folder's own skill to regent (#903). It runs no
 * model and starts no Daemon, so it costs nothing and plays no sound. Opt-in: `vp run test:live`
 * (see `liveFixture.ts`). `harnessSkills.test.ts` scripts what each one answers.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives real harnesses in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { scrubbedEnv } from "../src/env.ts";
import { OPENCODE_HARNESS } from "../src/opencode/harness.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { LIVE, SCENARIO_TIMEOUT } from "./liveFixture.ts";

const CASES = [
  { definition: PI_HARNESS, skills: ".pi/skills", launchArgs: ["--skill", ".pi/skills"] },
  { definition: CLAUDE_HARNESS, skills: ".claude/skills", launchArgs: [] },
  { definition: CODEX_HARNESS, skills: ".agents/skills", launchArgs: [] },
  { definition: OPENCODE_HARNESS, skills: ".opencode/skills", launchArgs: [] },
];

describe.skipIf(!LIVE)("a harness's skills, live", () => {
  it.live.each(CASES.map((at) => [at.definition.name, at] as const))(
    "lists a folder's own skill for %s",
    ([, { definition, skills, launchArgs }]) =>
      Effect.gen(function* () {
        const cwd = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgs-")));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true })),
        );
        const folder = NodePath.join(cwd, skills, "regent-probe");
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(folder, "SKILL.md"),
          "---\nname: regent-probe\ndescription: A probe\n---\nSay nothing.\n",
        );
        const env = scrubbedEnv(process.env) as Record<string, string>;
        const found = yield* definition.skills!({ cwd, env, launchArgs });
        expect(found).toContainEqual(expect.objectContaining({ name: "regent-probe" }));
      }).pipe(Effect.scoped),
    SCENARIO_TIMEOUT,
  );
});
