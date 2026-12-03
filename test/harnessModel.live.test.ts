/**
 * The Harness's own model, live (#245): with no model named anywhere, `regent new` succeeds for
 * Claude, pi, and Codex, the first turn runs on the Harness's default, and regent records it.
 * `harnessModel.test.ts` owns what regent does with the recorded model on a resume and an Attach.
 * Opt-in: `vp run test:live` (see `liveFixture.ts`).
 *
 * Claude's default is pinned through `ANTHROPIC_MODEL` in a restarted scratch Daemon's env,
 * which its Headless launches inherit, so Ben's config is not read.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads Ben's Codex config.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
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
} from "./liveFixture.ts";

/** Ben's Codex default model, read from his config. */
const codexDefaultModel = (): string => {
  const config = NodeFS.readFileSync(
    NodePath.join(NodeOS.homedir(), ".codex", "config.toml"),
    "utf8",
  );
  return /^model\s*=\s*"([^"]+)"/m.exec(config)![1]!;
};

describe.skipIf(!LIVE)("the Harness's own model, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("model");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  /** Creates a Thread with no model in a Project of `harness`, and returns what it recorded. */
  const recordedModel = async (harness: "claude" | "pi" | "codex") => {
    live.project(harness, { harness });
    const created = await live.regent(
      "new",
      "--project",
      harness,
      "--name",
      "m",
      "Reply with just: born",
    );
    expect(created.model).toBeNull();
    const ref = `${harness}/m`;
    expect(await live.turnEnded(ref, undefined)).toMatchObject({ status: "completed" });
    return (await live.show(ref)).model as string;
  };

  it(
    "Claude reports its default",
    async () => {
      await live.restartDaemonWith({ ANTHROPIC_MODEL: CLAUDE_MODEL });
      expect(await recordedModel("claude")).toContain("haiku");
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "pi reports its default",
    async () => {
      expect(await recordedModel("pi")).toBe(piDefaultModel());
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "Codex reports its default",
    async () => {
      expect(await recordedModel("codex")).toBe(codexDefaultModel());
    },
    SCENARIO_TIMEOUT,
  );
});
