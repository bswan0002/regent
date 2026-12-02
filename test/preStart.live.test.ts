/**
 * The `pre-start` Hook, live (#178, ADR-0015): the real CLI, Daemon, Rex, Claude Code, and a real
 * Hook process, in a scratch Rex session (see `liveFixture.ts`). Opt-in: `vp run test:live`.
 *
 * The open-with-Parent recipe: Ben has a Claude Parent open in a tab, and Delegates a Child under
 * it. The Child's `pre-start` Hook sees the Parent Attached and runs `regent attach` with the
 * Parent's block as the Origin, so the Child is born in its visible TUI, opened by the default
 * Layout, and its first turn runs there, not in a Headless process.
 *
 * pi follows the same recipe (#215): the Parent is born in its TUI with `regent new --attach`,
 * and the Child in its own, each on a session file regent names where pi keeps its sessions.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the Hook script and reads its log.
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
  POLL,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

/** The recipe as a Node script, so it needs neither jq nor a `regent` on PATH. */
const followScript = (log: string) => `
import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const input = JSON.parse(readFileSync(0, "utf8"));
const attach = input.parent?.attach ?? null;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ thread: input.thread.id, parent: attach }) + "\\n");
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
      const log = NodePath.join(live.configDir, "pre-start.log");
      const script = NodePath.join(live.configDir, "follow.mjs");
      NodeFS.writeFileSync(script, followScript(log));
      // A Project Hook, so the pi scenario's Threads do not run it.
      live.appendProject(
        "prestart",
        `[hooks.pre-start]\nfollow = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
      );

      // Ben opens the Parent; its own pre-start finds no Parent and leaves it alone.
      const lead = await live.regent("new", "--project", "prestart", "--name", "lead", "--attach");
      const parent = await live.attached("prestart/lead");
      const parentBlock: string = parent.attach.block;
      expect(parent.attach).toMatchObject({ requestedBy: "ben" });

      const delegated = await live.regent(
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
      expect(child.attach).toMatchObject({
        requestedBy: "hook:follow",
        origin: parentBlock,
      });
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
      await expect
        .poll(async () => (await live.regent("requests", "--all")).requests, POLL)
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ responderId: delegated.thread.id, state: "replied" }),
          ]),
        );

      const runs = NodeFS.readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(runs).toEqual([
        { thread: lead.id, parent: null },
        {
          thread: delegated.thread.id,
          parent: expect.objectContaining({ status: "running", block: parentBlock }),
        },
      ]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "births a pi Child in its visible TUI beside its Attached pi Parent, through the Hook's Attach",
    async () => {
      const cwd = live.project("prestartpi", { harness: "pi", model: piDefaultModel() });
      const log = NodePath.join(live.configDir, "pre-start-pi.log");
      const script = NodePath.join(live.configDir, "follow-pi.mjs");
      NodeFS.writeFileSync(script, followScript(log));
      live.appendProject(
        "prestartpi",
        `[hooks.pre-start]\nfollow = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
      );

      // Ben opens a new pi Parent: born in its TUI, before any turn.
      const lead = await live.regent(
        "new",
        "--project",
        "prestartpi",
        "--name",
        "lead",
        "--attach",
      );
      const parent = await live.attached("prestartpi/lead");
      const parentBlock: string = parent.attach.block;

      const delegated = await live.regent(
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
      await expect
        .poll(async () => (await live.regent("requests", "--all")).requests, POLL)
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ responderId: delegated.thread.id, state: "replied" }),
          ]),
        );

      const runs = NodeFS.readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(runs).toEqual([
        { thread: lead.id, parent: null },
        {
          thread: delegated.thread.id,
          parent: expect.objectContaining({ status: "running", block: parentBlock }),
        },
      ]);
    },
    SCENARIO_TIMEOUT,
  );
});
