/**
 * The workflow guide's examples (#168) in real Rex: the minimized-float layout running
 * `regent attach --here` end to end, with the real CLI, daemon, and Claude Code, and the
 * Advisor's Rex action run by `rex do`. They hold Rex to the argv the examples pass it.
 * `attachWrapper.test.ts` and `launchEnv.test.ts` own the TUI's PATH (#214, #497). Runs in the
 * scratch Rex session `liveFixture.ts` creates and kills. Opt-in: `vp run test:live`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives the real `rex` CLI and writes the action's stand-in for regent.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  REX,
  rex,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

const EXAMPLES = NodePath.resolve(import.meta.dirname, "../docs/user/examples");

interface SessionView {
  readonly windows: ReadonlyArray<{
    readonly layers: ReadonlyArray<{
      readonly kind: string;
      readonly state?: string;
      readonly blocks: ReadonlyArray<{ readonly block_id: string; readonly label: string }>;
    }>;
  }>;
}

describe.skipIf(!LIVE)("the workflow guide's examples, live", () => {
  let live: LiveFixture;
  let origin: string;
  const view = () => JSON.parse(rex("api", "call", "-s", origin, "session.view")) as SessionView;
  /** The floating layers of the origin's window. */
  const floating = () =>
    view()
      .windows.filter((window) =>
        window.layers.some((layer) => layer.blocks.some((block) => block.block_id === origin)),
      )
      .flatMap((window) => window.layers.filter((layer) => layer.kind === "floating"))
      .map((layer) => ({ state: layer.state, blocks: layer.blocks.map((block) => block.label) }));

  beforeAll(() => {
    live = makeLiveFixture("guide");
    live.project("guide", { harness: "claude", model: CLAUDE_MODEL });
    const listed = JSON.parse(rex("ls", "--json")) as {
      sessions: Array<{ session_id: string; label: string }>;
    };
    const session = listed.sessions.find((s) => s.label === live.rexSession)!.session_id;
    const blocks = JSON.parse(rex("block", "ls", "-s", session, "--json")) as {
      blocks: Array<{ block_id: string }>;
    };
    origin = blocks.blocks[0]!.block_id;
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "float-minimized.sh runs attach --here in a minimized layer over the origin's tab, and detach closes it",
    async () => {
      const script = NodePath.join(EXAMPLES, "layouts", "float-minimized.sh");
      live.appendProject("guide", `[roles.floater]\nlayout = ${JSON.stringify(script)}\n`);
      await live.regent(
        "create",
        "--project",
        "guide",
        "--role",
        "floater",
        "--name",
        "floater",
        "--attach",
        "--rex-block",
        origin,
      );
      const attached = await live.attached("guide:floater");
      expect(attached.attach).toMatchObject({ requestedBy: "human", origin });
      expect(floating()).toEqual([{ state: "minimized", blocks: ["floater"] }]);

      await live.regent("detach", "guide:floater");
      await expect.poll(async () => (await live.show("guide:floater")).mode, POLL).toBe("headless");
      await expect.poll(floating, POLL).toEqual([]);
    },
    SCENARIO_TIMEOUT,
  );

  it("regent-advisor's question to Rex, a pane's working directory, gets an answer", () => {
    const process = JSON.parse(rex("block", "call", "-s", origin, "-b", origin, "process")) as {
      foreground?: { cwd?: string };
      child?: { cwd?: string };
    };
    expect(process.foreground?.cwd ?? process.child?.cwd).toMatch(/^\//);
  });

  it("the Advisor's Rex action runs regent advisor by absolute path, with the focused block", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(live.configDir, "advisor-"));
    const out = NodePath.join(dir, "args");
    const regent = NodePath.join(dir, "regent");
    NodeFS.writeFileSync(
      regent,
      `#!/bin/sh\n{ printf '%s\\n' "$@"; printf 'PATH=%s\\n' "$PATH"; } > '${out}'\n`,
      { mode: 0o755 },
    );
    const action = NodePath.join(dir, "advisor.lua");
    NodeFS.writeFileSync(
      action,
      NodeFS.readFileSync(NodePath.join(EXAMPLES, "rex", "advisor.lua"), "utf8")
        .replace('"/absolute/path/to/regent"', JSON.stringify(regent))
        .replace('"/your/PATH"', '"/usr/bin:/bin"'),
    );
    // `rex do` gives the action the block that REX_BLOCK names, as a key press gives the focused one.
    NodeChildProcess.execFileSync(REX, ["do", action, "--action", "regent_advisor"], {
      env: { ...process.env, REX_BLOCK: origin },
    });
    expect(NodeFS.readFileSync(out, "utf8")).toBe(
      `advisor\n--rex-block\n${origin}\nPATH=/usr/bin:/bin\n`,
    );
  });
});
