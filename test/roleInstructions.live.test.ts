/**
 * A role's standing instructions reach a Thread born attached whose first turn the user types
 * (#842, #844), with the real CLI, daemon, Rex, and TUIs: no regent delivery carries them there.
 * The Codex case runs only where `attachCodex.live.test.ts` does, in its trusted workspace.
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
  CODEX_TRUSTED,
  codexReady,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  POLL,
  screen,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

const INSTRUCTIONS = `instructions = """
You are the lead of this project.

When the user asks for your role check, reply with just: LEAD-42
"""
`;

const ASK = "What is your role check? Answer without calling any tool.";

describe.skipIf(!LIVE)("a role's instructions in a Thread born attached, live (#842, #844)", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("role");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  /** The block of the Thread's TUI, once it takes typed input. */
  const tuiReady = async (harness: string, ref: string): Promise<string> => {
    if (harness === "pi" || harness === "claude") return (await live.attached(ref)).attach.block;
    await expect.poll(async () => (await live.show(ref)).attach?.status, POLL).toBe("running");
    const block: string = (await live.show(ref)).attach.block;
    if (harness === "codex") await codexReady(block);
    else await expect.poll(() => screen(block).includes("ctrl+p commands"), POLL).toBe(true);
    return block;
  };

  const cases = [
    { harness: "pi", runs: true },
    { harness: "claude", runs: true },
    { harness: "opencode", runs: true },
    { harness: "codex", runs: CODEX_TRUSTED },
  ] as const;

  for (const { harness, runs } of cases) {
    it.skipIf(!runs)(
      `${harness} follows them on a first turn the user types, and on one regent delivers`,
      async () => {
        const name = `role${harness}`;
        if (harness === "codex") live.codexProject(name);
        else if (harness === "opencode") live.project(name, { harness });
        else {
          const model = harness === "pi" ? piDefaultModel() : CLAUDE_MODEL;
          live.project(name, { harness, model });
        }
        NodeFS.mkdirSync(NodePath.join(live.configDir, "roles"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(live.configDir, "roles", "lead.toml"), INSTRUCTIONS);
        if (harness === "pi") live.appendProject(name, live.piShimLaunchEnv("lead"));
        const create = (thread: string, ...task: Array<string>) =>
          live.regent(
            "create",
            "--project",
            name,
            "--role",
            "lead",
            "--name",
            thread,
            "--attach",
            ...task,
          );
        const answers = async (ref: string, origin: "human" | "regent") => {
          const ended = await live.turnEnded(ref, undefined);
          expect(ended, JSON.stringify(ended)).toMatchObject({
            status: "completed",
            origin,
            finalText: expect.stringContaining("LEAD-42"),
          });
        };

        await create("typed");
        typeInto(await tuiReady(harness, `${name}:typed`), ASK);
        await answers(`${name}:typed`, "human");

        await create("told", ASK);
        await answers(`${name}:told`, "regent");
      },
      SCENARIO_TIMEOUT,
    );
  }
});
