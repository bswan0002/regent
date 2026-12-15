/**
 * The workflow guide's examples (#168) in real Rex: the minimized-float layout running
 * `regent attach --here` end to end, with the real CLI, daemon, and Claude Code, and the
 * Advisor's Rex action run by `rex do`. They hold Rex to the argv the examples pass it. Each layout
 * and the chat-zoom hook does its Rex steps in Lua that `workflowGuide.test.ts`'s fake can't run,
 * so they run here, in a scratch Rex session of their own.
 * `attachWrapper.test.ts` and `launchEnv.test.ts` own the TUI's PATH (#214, #497). Runs in the
 * scratch Rex session `liveFixture.ts` creates and kills. Opt-in: `vp run test:live`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives the real `rex` CLI and writes the action's stand-in for regent.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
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
import { newScratchRexSession } from "./rexScratch.ts";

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

interface LiveWindow {
  readonly window_id: string;
  readonly label: string;
  readonly focused_block_id?: string;
  readonly zoomed_block_id?: string | null;
  readonly tiled_zoomed_block_id?: string | null;
  readonly layers: ReadonlyArray<{
    readonly layer_id: string;
    readonly kind: string;
    readonly state?: string;
    readonly bounds: ReadonlyArray<number>;
    readonly layout?: unknown;
    readonly blocks: ReadonlyArray<{ readonly block_id: string; readonly label: string }>;
  }>;
}

describe.skipIf(!LIVE)("the example layouts and chat-zoom.sh, live", () => {
  let session: string;
  let origin: string;
  let originWindow: string;
  let cwd: string;
  const call = (method: string, input: object = {}) =>
    JSON.parse(
      rex("api", "call", "-s", session, method, JSON.stringify({ session_id: session, ...input })),
    ) as Record<string, unknown>;
  const view = () =>
    call("session.view") as { active_window_id: string; windows: ReadonlyArray<LiveWindow> };
  const windowOf = (id: string) => view().windows.find((window) => window.window_id === id)!;
  const blocks = () =>
    new Set(
      view().windows.flatMap((w) => w.layers.flatMap((l) => l.blocks.map((b) => b.block_id))),
    );
  /** Runs `script` with `input` and `env`, then the blocks it opened. */
  const run = (script: string, input: string, env: Record<string, string> = {}) => {
    const before = blocks();
    const stdout = NodeChildProcess.execFileSync(script, {
      input,
      encoding: "utf8",
      env: { HOME: process.env["HOME"]!, PATH: process.env["PATH"]!, ...env },
    });
    return { stdout, opened: [...blocks()].filter((block) => !before.has(block)) };
  };
  const layout = (name: string, focus: boolean) =>
    run(
      NodePath.join(EXAMPLES, "layouts", name),
      JSON.stringify({
        version: 1,
        thread: { id: "t-1", name: `tui-${name}` },
        project: null,
        harness: "claude",
        cwd,
        origin: { block: origin },
        parent: null,
        requestedBy: "human",
        focus,
        command: ["/usr/bin/env", "REGENT_LIVE_LAYOUT=1", "/bin/sleep", "600"],
      }) + "\n",
    );
  /** The one block a layout opened, running its command in `cwd`, labelled `label` if given. */
  const opened = async (blockIds: ReadonlyArray<string>, label?: string) => {
    expect(blockIds).toHaveLength(1);
    const block = blockIds[0]!;
    await expect
      .poll(() => {
        const process = JSON.parse(rex("block", "call", "-s", session, "-b", block, "process")) as {
          child?: { name?: string; cwd?: string };
        };
        return process.child;
      }, POLL)
      .toMatchObject({ name: "sleep", cwd });
    if (label !== undefined) {
      const placed = view()
        .windows.flatMap((w) => w.layers.flatMap((l) => l.blocks))
        .find((b) => b.block_id === block)!;
      expect(placed.label).toBe(label);
    }
    return block;
  };
  const focus = (block: string) => call("session.focus_block", { block_id: block });

  beforeAll(() => {
    cwd = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-layout-")));
    const created = newScratchRexSession(`regent-live-layouts-${process.pid}`);
    session = created.id;
    origin = created.firstBlock;
    originWindow = windowOf(
      view().windows.find((w) => w.layers.some((l) => l.blocks.some((b) => b.block_id === origin)))!
        .window_id,
    ).window_id;
    // A pane beside the origin, so zoom has something to hide, and a tab after the origin's.
    rex("split", "-s", session, "-b", origin, "--focus=false", "--", "/bin/sleep", "600");
    rex("window", "new", "-s", session, "after", "--focus=false", "--", "/bin/sleep", "600");
  });
  beforeEach(() => focus(origin));
  afterAll(() => {
    if (session !== undefined) rex("kill", session);
    if (cwd !== undefined) NodeFS.rmSync(cwd, { recursive: true, force: true });
  }, CLEANUP_TIMEOUT);

  it(
    "float.sh floats the TUI over the origin's tab and focuses it",
    async () => {
      const { opened: ids } = layout("float.sh", true);
      const block = await opened(ids, "tui-float.sh");
      const window = windowOf(originWindow);
      const layer = window.layers.find((l) => l.blocks.some((b) => b.block_id === block))!;
      expect(layer).toMatchObject({ kind: "floating", bounds: [0.1, 0.1, 0.8, 0.8] });
      expect(layer.state ?? "normal").toBe("normal");
      expect(window.focused_block_id).toBe(block);
      call("session.close_layer", { layer_id: layer.layer_id });
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "float-minimized.sh floats it minimized, and leaves focus on the origin",
    async () => {
      const { opened: ids } = layout("float-minimized.sh", true);
      const block = await opened(ids, "tui-float-minimized.sh");
      const window = windowOf(originWindow);
      const layer = window.layers.find((l) => l.blocks.some((b) => b.block_id === block))!;
      expect(layer).toMatchObject({
        kind: "floating",
        state: "minimized",
        bounds: [0.5, 0.05, 0.48, 0.9],
      });
      expect(window.focused_block_id).toBe(origin);
      call("session.close_layer", { layer_id: layer.layer_id });
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "tab-after-origin.sh opens a tab right after the origin's, and leaves the origin's tab active",
    async () => {
      const before = view().windows.map((w) => w.window_id);
      const { opened: ids } = layout("tab-after-origin.sh", false);
      // The Thread's name labels the tab; its pane keeps Rex's own label, as `rex window new` gives it.
      const block = await opened(ids);
      const after = view();
      const created = after.windows.find((w) => !before.includes(w.window_id))!;
      expect(created.label).toBe("tui-tab-after-origin.sh");
      const order = after.windows.map((w) => w.window_id);
      expect(order[order.indexOf(originWindow) + 1]).toBe(created.window_id);
      expect(order.filter((id) => id !== created.window_id)).toEqual(before);
      expect(after.active_window_id).toBe(originWindow);
      expect(created.layers.flatMap((l) => l.blocks.map((b) => b.block_id))).toEqual([block]);
      call("session.close_window", { window_id: created.window_id });
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "split.sh splits the origin, the TUI on the right with 40% of it, focused",
    async () => {
      const { opened: ids } = layout("split.sh", true);
      const block = await opened(ids, "tui-split.sh");
      const window = windowOf(originWindow);
      interface Node {
        readonly block_id?: string;
        readonly split?: { direction: string; ratio: number; before: Node; after: Node };
      }
      const splits = (node: Node): ReadonlyArray<NonNullable<Node["split"]>> =>
        node.split === undefined
          ? []
          : [node.split, ...splits(node.split.before), ...splits(node.split.after)];
      expect(
        splits(window.layers[0]!.layout as Node).find((s) => s.after.block_id === block),
      ).toMatchObject({ direction: "horizontal", ratio: 0.6, before: { block_id: origin } });
      expect(window.focused_block_id).toBe(block);
      call("block.close", { block_id: block });
    },
    SCENARIO_TIMEOUT,
  );

  it("chat-zoom.sh zooms the origin for a visit and undoes only its own zoom", () => {
    const hook = NodePath.join(EXAMPLES, "rex", "chat-zoom.sh");
    const zoomed = () => {
      const window = windowOf(originWindow);
      return window.zoomed_block_id ?? window.tiled_zoomed_block_id ?? null;
    };
    const chat = (event: "enter" | "leave", state: string | null) =>
      run(
        hook,
        JSON.stringify({
          version: 1,
          event,
          origin: { block: origin },
          project: null,
          thread: { id: "t-1", name: "editor" },
          state,
        }) + "\n",
        { REX_BLOCK: origin },
      ).stdout.trim();

    // A visit zooms the origin and saves its window as state, which its leave undoes.
    const state = chat("enter", null);
    expect(state).toBe(originWindow);
    expect(zoomed()).toBe(origin);
    chat("leave", state);
    expect(zoomed()).toBe(null);

    // A zoom the visit found stays after it.
    call("session.zoom_block", { block_id: origin, zoom: true });
    expect(chat("enter", null)).toBe("");
    chat("leave", null);
    expect(zoomed()).toBe(origin);
    call("session.zoom_block", { block_id: origin, zoom: false });
  });
});
