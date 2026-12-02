/**
 * The Harness's own model, live (#245): with no model named anywhere, `regent new` succeeds for
 * Claude, pi, and Codex, the first turn runs on the Harness's default, and regent records the
 * model it ran. Opt-in: `pnpm test:live` (see `liveFixture.ts`).
 *
 * The default changes between turns without touching Ben's config: Claude's through
 * `ANTHROPIC_MODEL` in a restarted scratch Daemon's env, which its Headless launches inherit;
 * pi's through the temp Project's own `.pi/settings.json`. A Claude resume would otherwise run
 * on the new default, and Claude's Attached TUI on Ben's own, so its turns show the recorded
 * model was passed. pi and Codex restore a resumed session's model themselves, so theirs only
 * show that a resume keeps it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads transcripts and Ben's Codex config, and writes a temp Project's pi settings.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  claudeRows,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  POLL,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

/** Another Claude model, for a default that changed. */
const CLAUDE_OTHER = "claude-sonnet-5-5";
/** Another model of pi's `openai-codex` provider, for a default that changed. */
const PI_OTHER = "gpt-6-luna";

/** The model of each assistant message in a Claude transcript, in order. */
const claudeModels = (cwd: string, session: string): Array<string> =>
  claudeRows(cwd, session)
    .filter((row) => row.type === "assistant" && row.isSidechain !== true)
    .map((row) => row.message?.model as string)
    .filter((model) => typeof model === "string" && model !== "<synthetic>");

/** The `provider/model` of each assistant message in a pi session file, in order. */
const piModels = (sessionFile: string): Array<string> =>
  NodeFS.readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line))
    .filter((row) => row.type === "message" && row.message?.role === "assistant")
    .map((row) => `${row.message.provider}/${row.message.model}`);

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

  it(
    "Claude runs its default, records it, and keeps it across a changed default and an Attach",
    async () => {
      await live.restartDaemonWith({ ANTHROPIC_MODEL: CLAUDE_MODEL });
      const root = live.project("claude", { harness: "claude" });
      const created = await live.regent(
        "new",
        "--project",
        "claude",
        "--name",
        "m",
        "Reply with just: born",
      );
      expect(created.model).toBeNull();
      const ref = "claude/m";
      await live.turnEnded(ref, undefined);
      const born = await live.show(ref);
      const session: string = born.session.current;
      const recorded: string = born.model;
      expect(recorded).toContain("haiku");
      // One row per content block, all from the one model.
      expect(new Set(claudeModels(root, session))).toEqual(
        new Set([expect.stringContaining("haiku")]),
      );

      // The default changes: a resume still passes the recorded model.
      await live.restartDaemonWith({ ANTHROPIC_MODEL: CLAUDE_OTHER });
      const mark = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: resumed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({ status: "completed" });
      expect((await live.show(ref)).model).toBe(recorded);
      expect(claudeModels(root, session).at(-1)).toContain("haiku");

      // The Attached TUI runs on the recorded model, not Ben's own default.
      expect(await live.regent("attach", ref)).toMatchObject({ outcome: "attaching" });
      const block: string = (await live.attached(ref)).attach.block;
      // Read from the transcript: the TUI's hooks come from Ben's installed plugin, which may
      // speak an older protocol than this checkout.
      const before = claudeModels(root, session).length;
      typeInto(block, "Reply with just: typed");
      await expect.poll(() => claudeModels(root, session).length, POLL).toBeGreaterThan(before);
      expect(claudeModels(root, session).at(-1)).toContain("haiku");
      typeInto(block, "/exit");
      await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "pi runs its default, records it, and keeps it when the default changes",
    async () => {
      const root = live.project("pi", { harness: "pi" });
      const created = await live.regent(
        "new",
        "--project",
        "pi",
        "--name",
        "m",
        "Reply with just: born",
      );
      expect(created.model).toBeNull();
      const ref = "pi/m";
      await live.turnEnded(ref, undefined);
      const born = await live.show(ref);
      expect(born.model).toBe(piDefaultModel());
      expect(piModels(born.session.current)).toEqual([piDefaultModel()]);

      const [provider] = piDefaultModel().split("/");
      NodeFS.mkdirSync(NodePath.join(root, ".pi"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(root, ".pi", "settings.json"),
        JSON.stringify({ defaultProvider: provider, defaultModel: PI_OTHER }),
      );
      await live.restartDaemonWith({});
      const mark = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: resumed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({ status: "completed" });
      expect((await live.show(ref)).model).toBe(piDefaultModel());
      expect(piModels(born.session.current).at(-1)).toBe(piDefaultModel());
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "Codex runs its default, records it, and keeps it on a resume",
    async () => {
      live.project("codex", { harness: "codex" });
      const created = await live.regent(
        "new",
        "--project",
        "codex",
        "--name",
        "m",
        "Reply with just: born",
      );
      expect(created.model).toBeNull();
      const ref = "codex/m";
      expect(await live.turnEnded(ref, undefined)).toMatchObject({ status: "completed" });
      expect((await live.show(ref)).model).toBe(codexDefaultModel());

      await live.restartDaemonWith({});
      const mark = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: resumed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({ status: "completed" });
      expect((await live.show(ref)).model).toBe(codexDefaultModel());
    },
    SCENARIO_TIMEOUT,
  );
});
