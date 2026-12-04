/**
 * The `pre-start` Hook, live (#178, ADR-0015): the real CLI, Daemon, Rex, Claude Code, and a real
 * Hook process, in a scratch Rex session (see `liveFixture.ts`). Opt-in: `vp run test:live`.
 *
 * The open-with-Parent recipe: the user has a Claude Parent open in a tab, and Delegates a Child under
 * it. The Child's `pre-start` Hook sees the Parent Attached and runs `regent attach` with the
 * Parent's block as the Origin, so the Child is born in its visible TUI, opened by the default
 * Layout, and its first turn runs there, not in a Headless process.
 *
 * pi follows the same recipe (#215): the Parent is born in its TUI with `regent new --attach`,
 * and the Child in its own, each on a session file regent names where pi keeps its sessions.
 *
 * `preStart.test.ts` owns the birth logic: the Hook's payload, its Attach as hook:<name>, the
 * Origin, and the Reply. These keep what only the real Harness shows: the first turn ran in its
 * TUI.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the Hook script.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { BIN } from "./cliProcess.ts";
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
  execFileSync(process.execPath, [${JSON.stringify(BIN)}, "attach", input.thread.id, "--rex-block", attach.block], { stdio: "inherit" });
}
`;

describe.skipIf(!LIVE)("pre-start, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("prestart");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "births a Child in its visible TUI beside its Attached Parent, through the Hook's Attach",
    async () => {
      live.project("prestart", { harness: "claude", model: CLAUDE_MODEL });
      const script = NodePath.join(live.configDir, "follow.mjs");
      NodeFS.writeFileSync(script, followScript());
      // A Project Hook, so the pi scenario's Threads do not run it.
      live.appendProject(
        "prestart",
        `[hooks.pre-start]\nfollow = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
      );

      await live.regent("new", "--project", "prestart", "--name", "lead", "--attach");
      const parentBlock: string = (await live.attached("prestart/lead")).attach.block;

      await live.regent(
        "delegate",
        "--project",
        "prestart",
        "--parent",
        "prestart/lead",
        "--name",
        "review",
        "Reply with just: reviewed",
      );
      const ref = "prestart/review";
      const child = await live.attached(ref);
      expect(child.attach).toMatchObject({ requestedBy: "hook:follow", origin: parentBlock });
      // Its first turn, the Request, runs in that TUI: born there, not Headless.
      const first = await live.turnEnded(ref, undefined);
      expect(first).toMatchObject({ status: "completed", origin: "regent" });
      const shown = await live.show(ref);
      expect(shown).toMatchObject({ mode: "attached", attach: { block: child.attach.block } });
      expect(shown.recentTurns).toHaveLength(1);
      expect(
        claudeRows(shown.cwd, shown.session.current).find((row) => row.type === "api-request")
          ?.querySource,
      ).toBe("repl_main_thread");
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "births a pi Child in its visible TUI beside its Attached pi Parent, through the Hook's Attach",
    async () => {
      const cwd = live.project("prestartpi", { harness: "pi", model: piDefaultModel() });
      const script = NodePath.join(live.configDir, "follow-pi.mjs");
      NodeFS.writeFileSync(script, followScript());
      live.appendProject(
        "prestartpi",
        `[hooks.pre-start]\nfollow = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
      );

      // The user opens a new pi Parent: born in its TUI, before any turn.
      await live.regent("new", "--project", "prestartpi", "--name", "lead", "--attach");
      const parentBlock: string = (await live.attached("prestartpi/lead")).attach.block;

      await live.regent(
        "delegate",
        "--project",
        "prestartpi",
        "--parent",
        "prestartpi/lead",
        "--name",
        "review",
        "Reply with just: reviewed",
      );
      const ref = "prestartpi/review";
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
