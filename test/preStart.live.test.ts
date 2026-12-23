/**
 * The `pre-start` hook, live (#178, ADR-0015): the real CLI, daemon, Rex, Claude Code, and a real
 * hook process, in a scratch Rex session (see `liveFixture.ts`). Opt-in: `vp run test:live`.
 *
 * The open-with-parent recipe: the user has a Claude parent open in a tab, and creates a child under
 * it. The child's `pre-start` hook sees the parent attached and runs `regent attach` with the
 * parent's block as the origin, so the child is born in its visible TUI, opened by the default
 * layout, and its first turn runs there, not in a headless process.
 *
 * pi follows the same recipe (#215): the parent is born in its TUI with `regent create --attach`,
 * and the child in its own, each on a session file regent names where pi keeps its sessions.
 *
 * `preStart.test.ts` owns the birth logic: the hook's payload, its attach as hook:<name>, the
 * origin, and the Reply. These keep what only the real harness shows: the first turn ran in its
 * TUI.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the hook script.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { BIN, RUNTIME } from "./cliProcess.ts";
import {
  CLAUDE_MODEL,
  claudeRows,
  CLEANUP_TIMEOUT,
  LINEAR,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piChain,
  piDefaultModel,
  piSessionDir,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

/** The recipe as a Node script, so it needs neither jq nor a `regent` on PATH. */
const followScript = () => `
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const input = JSON.parse(readFileSync(0, "utf8"));
const attach = input.parent?.attach ?? null;
if (attach?.status === "running" && attach.block) {
  execFileSync(${JSON.stringify(RUNTIME)}, [${JSON.stringify(BIN)}, "attach", input.thread.id, "--rex-block", attach.block], { stdio: "inherit" });
}
`;

describe.skipIf(!LIVE)("pre-start, live", () => {
  let live: LiveFixture;
  beforeAll(async () => {
    live = makeLiveFixture("prestart");
    // The Daemon runs in a zone no runner is in, and the TUIs in the runner's own: an attached
    // TUI's start, read in one and checked in the other, must still match (#485).
    await live.restartDaemonWith({ TZ: "Pacific/Kiritimati" });
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "births a child in its visible TUI beside its attached parent, through the hook's attach",
    async () => {
      live.project("prestart", { harness: "claude", model: CLAUDE_MODEL });
      const script = NodePath.join(live.configDir, "follow.mjs");
      NodeFS.writeFileSync(script, followScript());
      // A project hook, so the pi scenario's Threads do not run it.
      live.appendProject(
        "prestart",
        `[hooks.pre-start]\nfollow = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
      );

      await live.regent("create", "--project", "prestart", "--name", "lead", "--attach");
      const parentBlock: string = (await live.attached("prestart:lead")).attach.block;

      await live.regent(
        "create",
        "--project",
        "prestart",
        "--parent",
        "prestart:lead",
        "--name",
        "review",
        "Reply with just: reviewed",
      );
      const ref = "prestart:review";
      const child = await live.attached(ref);
      expect(child.attach).toMatchObject({ requestedBy: "hook:follow", origin: parentBlock });
      // Its first turn, the Request, runs in that TUI: born there, not headless.
      const first = await live.turnEnded(ref, undefined);
      expect(first).toMatchObject({ status: "completed", origin: "regent" });
      const shown = await live.show(ref);
      expect(shown).toMatchObject({ mode: "attached", attach: { block: child.attach.block } });
      expect(shown.recentTurns, JSON.stringify(shown)).toHaveLength(1);
      expect(
        claudeRows(shown.cwd, shown.session.current).find((row) => row.type === "api-request")
          ?.querySource,
      ).toBe("repl_main_thread");
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "births a pi child in its visible TUI beside its attached pi parent, through the hook's attach",
    async () => {
      const cwd = live.project("prestartpi", { harness: "pi", model: piDefaultModel() });
      const script = NodePath.join(live.configDir, "follow-pi.mjs");
      NodeFS.writeFileSync(script, followScript());
      live.appendProject(
        "prestartpi",
        `[hooks.pre-start]\nfollow = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
      );

      // The user opens a new pi parent: born in its TUI, before any turn.
      await live.regent("create", "--project", "prestartpi", "--name", "lead", "--attach");
      const parentBlock: string = (await live.attached("prestartpi:lead")).attach.block;

      await live.regent(
        "create",
        "--project",
        "prestartpi",
        "--parent",
        "prestartpi:lead",
        "--name",
        "review",
        "Reply with just: reviewed",
      );
      const ref = "prestartpi:review";
      const child = await live.attached(ref);
      expect(child.attach).toMatchObject({ requestedBy: "hook:follow", origin: parentBlock });
      // Its first turn, the Request, runs in that TUI, on the session file regent named.
      const first = await live.turnEnded(ref, undefined);
      expect(first).toMatchObject({ status: "completed", origin: "regent" });
      const shown = await live.show(ref);
      expect(shown).toMatchObject({ mode: "attached", attach: { block: child.attach.block } });
      expect(shown.recentTurns).toHaveLength(1);
      const session: string = shown.session.current;
      expect(NodePath.dirname(session)).toBe(piSessionDir(cwd));
      expect(piChain(session)).toEqual({ ...LINEAR, headers: 1 });
    },
    SCENARIO_TIMEOUT,
  );
});
