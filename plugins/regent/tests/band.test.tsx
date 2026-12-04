/**
 * The Claude band (`hooks/band.tsx`), run by `claude plugin test plugins/regent`. Each hook a test
 * registers stands for the engine beneath the plugin: the environment, the watch's child process,
 * and the `regent attach` a click runs.
 */
import type { On } from "claude-code";
import { expect, mock, test, type TestBody } from "claude-code/testing";
import { bandRow } from "./bandRow.ts";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const LEAD = "00000000-0000-4000-8000-000000000001";
const ENV = { REGENT_THREAD: LEAD, REGENT_NODE: "/node", REGENT_CLI: "/regent/bin/regent.ts" };
const SESSION = { CLAUDE_CODE_SESSION_ID: "session-1" };

const BAND = {
  plugin: "regent",
  surface: "terminal",
  component: "AbovePrompt",
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 20,
    bodyColumns: 60,
    scroll: { offset: 0, bodyRows: 19 },
    view: {},
  },
} as const;

/** A Thread as `regent list --json` prints it, with what the band reads. */
const thread = (id: string, name: string, fields: Record<string, unknown> = {}) => ({
  id,
  name,
  harness: "claude",
  parent: LEAD,
  turnState: "idle",
  attentionCount: 0,
  servedRequest: null,
  archivedAt: null,
  ...fields,
});

/**
 * The engine beneath the band, in a session Regent launched: each run of the watch prints its
 * `runs` entry's lists, one line each; the last run then runs on until the clock passes an hour,
 * and the others exit. `regent attach` answers `attach`. Returns what was spawned and run.
 */
const regentSession = (
  on: On,
  runs: ReadonlyArray<ReadonlyArray<ReadonlyArray<unknown>>>,
  attach = { exitCode: 0, stdout: "", stderr: "" },
) => {
  const clock = mock.clock(on, { now: NOW });
  mock.env(on, ENV);
  const spawned: Array<{ argv: readonly string[]; env: unknown }> = [];
  const ran: Array<{ argv: readonly string[]; env: unknown }> = [];
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("process.hookEnv", () => ({ value: SESSION }));
  on("ui.log", () => ({ value: undefined }));
  on("process.spawn", async function* (_, e) {
    spawned.push({ argv: e.argv, env: e.env });
    const run = spawned.length - 1;
    for (const threads of runs[run] ?? []) {
      yield {
        stream: "stdout",
        text: `${JSON.stringify({ project: null, threads, problems: [] })}\n`,
      };
    }
    if (run < runs.length - 1) return { value: { code: 1, signal: null } };
    await clock.sleep(3_600_000);
    return { value: { code: 0, signal: null } };
  });
  on("process.run", (_, e) => {
    ran.push({ argv: e.argv, env: e.init?.env });
    return { value: { ...attach, isStdoutTruncated: false, isStderrTruncated: false } };
  });
  return { clock, spawned, ran };
};

test("lists the Thread’s descendants as a tree, and a click attaches one as the agent", async ($, on) => {
  const child = thread("c1", "reviewer", {
    turnState: "working",
    attentionCount: 2,
    servedRequest: {
      firstLine: "Review the parser change for edge cases",
      openedAt: "2026-12-03T11:55:00Z",
    },
  });
  const grandchild = thread("c2", "tester", { parent: "c1", harness: "codex" });
  const { clock, spawned, ran } = regentSession(on, [[[child, grandchild]]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  expect(spawned).toEqual([
    {
      argv: [
        "/node",
        "/regent/bin/regent.ts",
        "list",
        "--watch",
        "--json",
        "--descendants-of",
        LEAD,
      ],
      env: SESSION,
    },
  ]);
  const ui = await $.ui.mount(BAND);
  const rows = await ui.findAll({ type: "Button" });
  expect(rows.map((row) => row.text)).toEqual([
    "reviewer claude working Review the parser change for… 5m !2",
    "  tester codex idle",
  ]);

  await ui.press({ key: "c2" });
  expect(ran).toEqual([
    { argv: ["/node", "/regent/bin/regent.ts", "attach", "c2", "--focus"], env: SESSION },
  ]);
  await ui.unmount();
});

test("never draws an archived descendant, even one that holds an attention item", async ($, on) => {
  const archivedAt = "2026-12-03T11:00:00Z";
  const threads = [
    thread("c1", "reviewer"),
    // `regent list` keeps an archived Thread with an open item, such as a kept workspace.
    thread("c2", "kept-worker", { archivedAt, attentionCount: 1 }),
    thread("c3", "archived-quiet", { archivedAt }),
  ];
  const { clock } = regentSession(on, [[threads]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  expect((await ui.findAll({ type: "Button" })).map((row) => row.text)).toEqual([
    "reviewer claude idle",
  ]);
  await ui.unmount();
});

test("never draws a settled descendant, should a list with one reach it", async ($, on) => {
  const threads = [
    thread("c1", "reviewer"),
    // `regent list --settled` would keep it, with `settledAt` set.
    thread("c2", "worker", { settledAt: "2026-12-03T11:00:00Z" }),
    thread("c3", "fixer", { settledAt: null }),
  ];
  const { clock } = regentSession(on, [[threads]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  expect((await ui.findAll({ type: "Button" })).map((row) => row.text)).toEqual([
    "reviewer claude idle",
    "fixer claude idle",
  ]);
  await ui.unmount();
});

test("draws nothing when every descendant is archived", async ($, on) => {
  const { clock } = regentSession(on, [
    [[thread("c1", "kept-worker", { archivedAt: "2026-12-03T11:00:00Z", attentionCount: 1 })]],
  ]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Box" })).toBeUndefined();
  await ui.unmount();
});

test("shows six rows at most, the last saying how many more there are", async ($, on) => {
  const threads = ["a", "b", "c", "d", "e", "f", "g", "h"].map((name) => thread(name, name));
  const { clock } = regentSession(on, [[threads]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  expect((await ui.findAll({ type: "Button" })).map((row) => row.text)).toEqual([
    "a claude idle",
    "b claude idle",
    "c claude idle",
    "d claude idle",
    "e claude idle",
  ]);
  expect((await ui.find({ type: "Text", text: /more/ }))?.text).toBe("+3 more");
  await ui.unmount();
});

test("follows the watch: the latest list replaces the last, and an empty one draws nothing", async ($, on) => {
  const { clock } = regentSession(on, [[[thread("c1", "reviewer")], []]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Button" })).toBeUndefined();
  await ui.unmount();
});

test("starts the watch again when it ends, and draws nothing until it prints", async ($, on) => {
  const { clock, spawned } = regentSession(on, [
    [[thread("c1", "reviewer")]],
    [[thread("c2", "tester")]],
  ]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ended = await $.ui.mount(BAND);
  expect(await ended.find({ type: "Button" })).toBeUndefined();
  await ended.unmount();
  await clock.advance(2_000);
  expect(spawned).toHaveLength(2);
  const again = await $.ui.mount(BAND);
  expect((await again.findAll({ type: "Button" })).map((row) => row.text)).toEqual([
    "tester claude idle",
  ]);
  await again.unmount();
});

test("says why when the attach fails", async ($, on) => {
  const { clock } = regentSession(on, [[[thread("c1", "reviewer")]]], {
    exitCode: 1,
    stdout: "",
    stderr: "regent: reviewer is archived.\n",
  });
  const toasts: Array<string | undefined> = [];
  on("ui.toast", (_, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "c1" });
  expect(toasts).toEqual(["regent: reviewer is archived."]);
  await ui.unmount();
});

test("marks each child by its attach: a dot when attached, and the attach under way", async ($, on) => {
  const threads = [
    thread("a", "attached-one", { attach: { status: "running", block: "block:a" } }),
    thread("b", "handing-off", {
      turnState: "working",
      attach: { status: "handoff", block: null },
    }),
    thread("c", "opening-one", { attach: { status: "opening", block: null } }),
    thread("d", "closing-one", { attach: { status: "closing", block: "block:d" } }),
    thread("e", "headless-one", { attach: null }),
  ];
  const { clock } = regentSession(on, [[threads]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  expect((await ui.findAll({ type: "Button" })).map((row) => row.text)).toEqual([
    "● attached-one claude idle attached",
    "handing-off claude working opening…",
    "opening-one claude idle opening…",
    "closing-one claude idle closing…",
    "headless-one claude idle",
  ]);
  expect((await ui.find({ type: "Text", text: "● " }))?.props).toMatchObject({ color: "green" });
  expect((await ui.find({ type: "Text", text: " opening…" }))?.props).toMatchObject({
    dimColor: true,
  });
  expect((await ui.find({ type: "Text", text: " attached" }))?.props).toMatchObject({
    dimColor: false,
  });
  await ui.unmount();
});

test("starts each row as the live test reads it: indent, the dot when attached, name, harness", async ($, on) => {
  const threads = [
    thread("c1", "lead-child", {
      turnState: "working",
      servedRequest: { firstLine: "Reply with just: ok", openedAt: "2026-12-03T11:59:00Z" },
    }),
    thread("c2", "nested", { parent: "c1", attach: { status: "running", block: "block:c2" } }),
    thread("c3", "opening-one", { harness: "codex", attach: { status: "opening", block: null } }),
    thread("c4", "attached-one", { attach: { status: "running", block: "block:c4" } }),
  ];
  const { clock } = regentSession(on, [[threads]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  const texts = (await ui.findAll({ type: "Button" })).map((row) => row.text);
  expect(texts).toHaveLength(4);
  expect(texts[0]).toMatch(bandRow("lead-child"));
  expect(texts[1]).toMatch(bandRow("nested", { attached: true }));
  expect(texts[2]).toMatch(bandRow("opening-one", { harness: "codex" }));
  expect(texts[3]).toMatch(bandRow("attached-one", { attached: true }));
  expect(texts[3]).not.toMatch(bandRow("attached-one"));
  await ui.unmount();
});

test("keeps each row inside the band: the Request is cut first, then the attach's word", async ($, on) => {
  const child = thread("c1", "reviewer", {
    turnState: "working",
    attentionCount: 2,
    servedRequest: {
      firstLine: "Review the parser change for edge cases",
      openedAt: "2026-12-03T11:55:00Z",
    },
    attach: { status: "running", block: "block:c1" },
  });
  const opening = thread("c2", "integration-tester", {
    harness: "codex",
    attach: { status: "opening", block: null },
  });
  const { clock } = regentSession(on, [[[child, opening]]]);
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const rowsAt = async (bodyColumns: number) => {
    const ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns } });
    const texts = (await ui.findAll({ type: "Button" })).map((row) => row.text);
    await ui.unmount();
    return texts;
  };
  expect(await rowsAt(60)).toEqual([
    "● reviewer claude working attached Review the parser… 5m !2",
    "integration-tester codex idle opening…",
  ]);
  expect(await rowsAt(40)).toEqual([
    "● reviewer claude working attached 5m !2",
    "integration-tester codex idle opening…",
  ]);
  expect(await rowsAt(36)).toEqual([
    "● reviewer claude working Rev… 5m !2",
    "integration-tester codex idle",
  ]);
});

test("a click on a child whose attach is under way says it is opening, and runs nothing", async ($, on) => {
  const { clock, ran } = regentSession(on, [
    [[thread("c1", "reviewer", { attach: { status: "opening", block: null } })]],
  ]);
  const toasts: Array<string | undefined> = [];
  on("ui.toast", (_, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await clock.settle();

  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "c1" });
  expect(ran).toEqual([]);
  expect(toasts).toEqual(["reviewer is opening; its TUI appears when it is ready."]);
  await ui.unmount();
});

/** In a session with `env`, the band draws nothing and starts no watch. */
const quiet =
  (env: Readonly<Record<string, string>>): TestBody =>
  async ($, on) => {
    mock.clock(on, { now: NOW });
    mock.env(on, env);
    const spawned: Array<readonly string[]> = [];
    on("session.start", (_, e) => ({ cwd: e.cwd }));
    on("process.spawn", async function* (_, e) {
      spawned.push(e.argv);
      // A hook on a stream is a generator; this one prints nothing.
      yield* [];
      return { value: { code: 0, signal: null } };
    });
    await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });

    const ui = await $.ui.mount(BAND);
    expect(await ui.find({ type: "Button" })).toBeUndefined();
    expect(spawned).toEqual([]);
    await ui.unmount();
  };

test("draws nothing and starts nothing in a session Regent did not launch", quiet({}));

test(
  "draws nothing and starts nothing in a headless session",
  quiet({ ...ENV, REGENT_HEADLESS: "1" }),
);
