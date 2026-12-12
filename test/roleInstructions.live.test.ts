/**
 * A role's standing instructions reach a Thread born attached whose first turn the user types
 * (#842), with the real CLI, daemon, Rex, and TUIs: no regent delivery carries them there.
 * `contextReinjection.test.ts` owns the rules. Opt-in:
 * `REGENT_LIVE=1 vp test run test/roleInstructions.live.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the role files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

const INSTRUCTIONS = `instructions = """
You are the lead of this project.

When the user asks for your role check, reply with just: LEAD-42
"""
`;

describe.skipIf(!LIVE)("a role's instructions in a Thread born attached, live (#842)", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("role");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it.each(["pi", "claude"] as const)(
    "%s follows them on the first turn the user types",
    async (harness) => {
      const name = `role${harness}`;
      live.project(name, { harness, model: harness === "pi" ? piDefaultModel() : CLAUDE_MODEL });
      NodeFS.mkdirSync(NodePath.join(live.configDir, "roles"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(live.configDir, "roles", "lead.toml"), INSTRUCTIONS);
      if (harness === "pi") live.appendProject(name, live.piShimLaunchEnv("lead"));

      await live.regent(
        "create",
        "--project",
        name,
        "--role",
        "lead",
        "--name",
        "lead",
        "--attach",
      );
      const ref = `${name}:lead`;
      const block: string = (await live.attached(ref)).attach.block;
      typeInto(block, "What is your role check? Answer without calling any tool.");
      const ended = await live.turnEnded(ref, undefined);
      expect(ended, JSON.stringify(ended)).toMatchObject({
        status: "completed",
        origin: "human",
        finalText: expect.stringContaining("LEAD-42"),
      });
    },
    SCENARIO_TIMEOUT,
  );
});
