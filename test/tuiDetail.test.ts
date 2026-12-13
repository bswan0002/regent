/**
 * The detail pane and strip (#546, spec `docs/research/tui-redesign.md`, Layout and Detail): the
 * spec's sample fleet rendered by the app with Ink's test renderer, at the spec's widths, and the
 * detail's lines as pure functions of the selection.
 */
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { detailLayout, paneLines, stripLines, waitLabel } from "../src/tui/detail.ts";
import type { FleetState, FleetThread, SettledRow, ThreadRow } from "../src/tui/fleetModel.ts";
import { cells, type Line } from "../src/tui/line.ts";
import { KEYS, renderTui, specFrame } from "./tuiRender.ts";
import { item, NOW, SAMPLE, thread } from "./tuiSample.ts";

const SPEC_80 = specFrame(`
 Regent · regent   Fleet  Inbox 3 · 1 new                           ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────────────────────────
  ● lead ◆ !1•
▌ ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideou…   12m
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (T…    9m
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow termin…    9m
  ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on re…   31m
  │ └ ○ reviewer-1
  ├ ◌ band-dots !1  Show attach state in the Claude band                     1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────────────────────────────────────
 tui-design  ● working  worker · claude · regent/tui-design
 lead · 12m  Design task, not a ticket: Ben finds regent tui hideous and wants…
────────────────────────────────────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  q quit          ? help
`);

const SPEC_100 = specFrame(`
 Regent · regent   Fleet  Inbox 3 · 1 new      ● 3 working  ◐ 1 waiting  ◌ 1 cut off  ■ 1 approval
────────────────────────────────────────────────────────────────────────────────────────────────────
  ● lead ◆ !1•                                                                         claude
  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideous and wants …  claude   12m
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (TUI) called r…  pi        9m
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow terminals            pi        9m
▌ ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on resize           claude   31m
  │ └ ○ reviewer-1                                                                     pi
  ├ ◌ band-dots !1  Show attach state in the Claude band                               claude    1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────────────────────────────────────────────────────────
 fix-peek-scroll  ■ needs approval  worker · claude · regent/fix-peek-scroll
 ! Bash wants approval: vp test run test/peek.test.ts
   Approve with regent approve, or deny with regent deny.
────────────────────────────────────────────────────────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  p scope  a archived  q quit         ? help
`);

const SPEC_140 = specFrame(`
 Regent · all projects   Fleet  Inbox 6 · 1 new                                        ● 4 working  ◐ 2 waiting  ◌ 1 cut off  ■ 1 approval
───────────────────────────────────────────────────────────────────────────────────────────┬────────────────────────────────────────────────
 ▾ regent  7  ●3 !3•                                                                       │ fix-peek-scroll  ■ needs approval
  ● lead ◆ !1•                                                                claude       │ worker · claude · claude-opus-5-5
  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideous a…  claude   12m │ headless  ⎇ regent/fix-peek-scroll
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (TUI)…  pi        9m │
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow terminals   pi        9m │ Request  from lead · 31m
▌ ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on resize  claude   31m │ Fix #540: peek loses its scroll position on
  │ └ ○ reviewer-1                                                            pi           │ resize
  ├ ◌ band-dots !1  Show attach state in the Claude band                      claude    1h │
  └ ▸ 2 settled                                                                            │ Needs You  i to act
  ▸ settled · 2                                                                            │ ! Bash wants approval: vp test run
 ▾ pi-package  2  ●1 !3                                                                    │   test/peek.test.ts
  ◐ style-pass !2 ⏸1                                                          pi           │   Approve with regent approve, or deny with
  └ ● footer-fit ◇ !1  Make the footer fit at 50 columns                      pi        3m │   regent deny.
                                                                                           │
                                                                                           │
                                                                                           │
                                                                                           │
                                                                                           │
───────────────────────────────────────────────────────────────────────────────────────────┴────────────────────────────────────────────────
 ⏎ open  i inbox 6  v peek  s settle  ←→ fold  n next needing you  p this project  a archived  R refresh PRs  q quit                 ? help
`);

/**
 * The spec's frame as this build draws it: the header keeps one cell after the long tallies where
 * the spec's 100- and 140-column frames keep two (`tuiHeader`).
 */
const asBuilt = (frame: ReadonlyArray<string>) =>
  frame.map((line, at) => (at === 0 ? line.replace(/ ● (\d) working/, "  ● $1 working") : line));

describe("regent tui's detail", () => {
  it.effect("draws the spec's 80-column frame, with the strip under the list", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(80, SPEC_80.length);
      yield* tui.emit(SAMPLE);
      yield* tui.select("tui-design");
      yield* tui.renders("tui-design in the strip", () =>
        tui.lines().some((line) => line.startsWith(" tui-design  ● working")),
      );
      expect(tui.lines()).toEqual(asBuilt(SPEC_80));
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 100-column frame, the strip showing what needs you", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(100, SPEC_100.length);
      yield* tui.emit(SAMPLE);
      yield* tui.select("fix-peek-scroll");
      yield* tui.renders("fix-peek-scroll in the strip", () =>
        tui.lines().some((line) => line.startsWith(" fix-peek-scroll  ■")),
      );
      expect(tui.lines()).toEqual(asBuilt(SPEC_100));
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 140-column frame, with the pane beside the list", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(140, SPEC_140.length, { all: true });
      yield* tui.emit(SAMPLE);
      yield* tui.select("fix-peek-scroll");
      yield* tui.renders(
        "fix-peek-scroll in the pane",
        () => tui.lines()[2]?.endsWith("│ fix-peek-scroll  ■ needs approval") === true,
      );
      expect(tui.lines()).toEqual(asBuilt(SPEC_140));
    }).pipe(Effect.scoped),
  );

  it.effect("shows neither pane nor strip while the list would keep fewer than 8 rows", () =>
    Effect.gen(function* () {
      // 80 columns: header 2, footer 2, and the strip 3, so 15 rows leave the list 8.
      const tui = yield* renderTui(80, 15);
      yield* tui.emit(SAMPLE);
      yield* tui.select("tui-design");
      yield* tui.renders("the strip", () =>
        tui.lines().some((line) => line.startsWith(" tui-design  ● working")),
      );
      yield* tui.resize(80, 14);
      yield* tui.renders("no strip", () =>
        tui.lines().every((line) => !line.startsWith(" tui-design  ● working")),
      );
      expect(tui.lines()).toHaveLength(14);

      // 140 columns: the pane takes no rows of its own, so it needs 12.
      yield* tui.resize(140, 12);
      yield* tui.renders("the pane", () => tui.lines()[1]?.includes("┬") === true);
      yield* tui.resize(140, 11);
      yield* tui.renders("no pane", () => tui.lines()[1]?.includes("┬") === false);
      expect(tui.lines().some((line) => line.includes("│ tui-design"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("only shows the selection as it moves, and opens only on Enter", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(140, 24);
      yield* tui.emit(SAMPLE);
      yield* tui.select("band-dots");
      yield* tui.renders(
        "band-dots in the pane",
        () => tui.lines()[2]?.endsWith("│ band-dots  ◌ cut off") === true,
      );
      yield* tui.select("lead", KEYS.up);
      yield* tui.renders(
        "lead in the pane",
        () => tui.lines()[2]?.endsWith("│ lead  ● working") === true,
      );
      expect(tui.attached).toEqual([]);
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["lead"]);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores a click on the pane, and keeps the status line in the list's column", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(140, 24);
      yield* tui.emit(SAMPLE);
      yield* tui.select("tui-design");
      // A left press and release on the pane's first line, beside lead's row, in SGR.
      yield* tui.press("\u001B[<0;120;3M\u001B[<0;120;3m");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the failed attach", () =>
        tui.lines().some((line) => line.startsWith(" ✗ unused")),
      );
      expect(tui.attached).toEqual(["tui-design"]);
      const status = tui.lines().find((line) => line.startsWith(" ✗ unused"))!;
      // The status line keeps to the list's 91 columns, and the pane runs on beside it.
      expect(status).toMatch(/^ ✗ unused +│$/);
      expect(status.indexOf("│")).toBe(91);
      expect(tui.lines().at(-2)).toBe(`${"─".repeat(91)}┴${"─".repeat(48)}`);
    }).pipe(Effect.scoped),
  );

  it.effect("counts a failure's rows at the list's width, where the pane would wrap it", () =>
    Effect.gen(function* () {
      // 13 rows leave 9 between the rules: 8 for the list and 1 for a status line at 140
      // columns, but this one wraps onto 2 in the list's 91, so the pane gives way.
      const tui = yield* renderTui(140, 13, { failure: "x".repeat(60) + " " + "y".repeat(60) });
      yield* tui.emit(SAMPLE);
      yield* tui.renders("the pane", () => tui.lines()[1]?.includes("┬") === true);
      yield* tui.press(KEYS.enter);
      yield* tui.renders(
        "the failure, and no pane",
        () =>
          tui.lines().some((line) => line.startsWith(" ✗ xxx")) &&
          tui.lines()[1]?.includes("┬") === false,
      );
      expect(tui.lines()).toHaveLength(13);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps every line inside the terminal at every width and height tried", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(140, 24, { all: true });
      yield* tui.emit(SAMPLE);
      yield* tui.select("fix-peek-scroll");
      yield* tui.renders("the tree", () => tui.lines().join("\n").includes("fix-peek-scroll"));
      for (const rows of [6, 12, 16, 30]) {
        for (let columns = 30; columns <= 160; columns += 1) {
          yield* tui.resize(columns, rows);
          yield* tui.renders(
            `${columns}×${rows}`,
            () => tui.lines()[1]?.replace(/[┬]/, "─") === "─".repeat(columns),
          );
          for (const line of tui.lines()) expect(cells(line)).toBeLessThanOrEqual(columns);
          expect(tui.lines().length).toBeLessThanOrEqual(rows);
        }
      }
    }).pipe(Effect.scoped),
  );
});

const text = (lines: ReadonlyArray<Line>) =>
  lines.map((line) =>
    line
      .map((part) => part.text)
      .join("")
      .trimEnd(),
  );

const threadRow = (of: FleetThread): ThreadRow => ({
  kind: "thread",
  thread: of,
  depth: 0,
  children: 0,
  collapsed: false,
});

const context = (state: FleetState = SAMPLE) => ({
  now: NOW,
  attention: state.attention,
  threads: state.threads,
});

describe("the detail's lines", () => {
  it("shows only what is present, and names the human as you (#805)", () => {
    const idle = thread("scout");
    expect(text(stripLines(threadRow(idle), context(), 80))).toEqual([
      " scout  ○ idle  worker · claude",
    ]);
    // No Request, an empty inbox, and an unspent Wake budget take no lines.
    expect(text(paneLines(threadRow(idle), context(), 48))).toEqual([
      " scout  ○ idle",
      " worker · claude",
      " headless",
    ]);
    const asked = thread("helper", {
      model: "gpt-5",
      request: { text: "Look around.", minutes: 2, requester: "human" },
    });
    expect(text(paneLines(threadRow(asked), context(), 48))).toEqual([
      " helper  ○ idle",
      " worker · claude · gpt-5",
      " headless",
      "",
      " Request  from you · 2m",
      " Look around.",
    ]);
    expect(text(stripLines(threadRow(asked), context(), 80))[1]).toBe(" you · 2m  Look around.");
  });

  it("shows a Thread's effort next to its model, only when it has one (#808)", () => {
    const deep = thread("deep", { model: "claude-opus-5-5", effort: "high" });
    expect(text(paneLines(threadRow(deep), context(), 60)).slice(0, 2)).toEqual([
      " deep  ○ idle",
      " worker · claude · claude-opus-5-5 · high effort",
    ]);
  });

  it("names a wait by its script and arguments, and keeps its age and timeout in sight (#766)", () => {
    expect(waitLabel(["sh", "/Users/ben/Dev/regent/.agents/skills/land/land.sh", "764"])).toBe(
      "land.sh 764",
    );
    expect(waitLabel(["/bin/bash", "-e", "/tmp/x/run.sh"])).toBe("run.sh");
    expect(waitLabel(["sh", "-c", "/abs/path/land.sh 764 &&  echo done"])).toBe(
      "land.sh 764 && echo done",
    );
    expect(waitLabel(["node", "bin/regent.ts", "wait"])).toBe("regent.ts wait");
    expect(waitLabel(["gh", "pr", "checks", "12", "--watch"])).toBe("gh pr checks 12 --watch");
    expect(waitLabel(["/usr/local/bin/gh", "run", "watch"])).toBe("gh run watch");
    // An option's value is never taken for the script.
    expect(waitLabel(["zsh", "-o", "errexit", "/tmp/land.sh", "764"])).toBe(
      "zsh -o errexit /tmp/land.sh 764",
    );
    expect(waitLabel(["node", "--require", "/tmp/a.cjs", "/tmp/b.js"])).toBe(
      "node --require /tmp/a.cjs /tmp/b.js",
    );
    expect(waitLabel(["sh", "-c", `"/tmp/land scripts/land.sh" 764`])).toBe(
      `"/tmp/land scripts/land.sh" 764`,
    );

    const waiting: FleetThread = {
      ...thread("lead"),
      waits: [
        {
          id: "wait-1",
          command: ["sh", "/Users/ben/Dev/regent/.agents/skills/land/land.sh", "764"],
          startedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 2 * 60_000)),
          timeoutMs: 2 * 3_600_000,
          logPath: "/tmp/wait-1.log",
        },
        {
          id: "wait-2",
          command: [
            "gh",
            "run",
            "watch",
            "1234567890",
            "--repo",
            "bswan0002/regent",
            "--exit-status",
          ],
          startedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 5_000)),
          timeoutMs: null,
          logPath: "/tmp/wait-2.log",
        },
      ],
    };
    const waitsAt = (width: number) => {
      const lines = text(paneLines(threadRow(waiting), context(), width));
      return lines.slice(lines.findIndex((line) => line.startsWith(" Waits")) + 1).slice(0, 2);
    };
    expect(waitsAt(48)).toEqual([
      " ◐ land.sh 764 · 2m of 2h 0m",
      " ◐ gh run watch 123456…egent --exit-status · 5s",
    ]);
    expect(waitsAt(24)).toEqual([" ◐ lan…64 · 2m of 2h 0m", " ◐ gh run …-status · 5s"]);
  });

  it("lists every pull request with its repo, state, number, and whole URL (#792)", () => {
    const owner = thread("worker", {
      branch: "worker",
      request: { text: "Ship it.", minutes: 2, requester: "human" },
      pullRequests: [
        {
          repo: "acme/api",
          number: 7,
          state: "open",
          url: "https://github.com/acme/api/pull/7",
        },
        {
          repo: "acme/web-frontend-monorepo",
          number: 1234,
          state: "merged",
          url: "https://github.com/acme/web-frontend-monorepo/pull/1234",
        },
      ],
    });
    const lines = paneLines(threadRow(owner), context(), 40);
    expect(text(lines).slice(0, 11)).toEqual([
      " worker  ○ idle",
      " worker · claude",
      " headless  ⎇ worker",
      "",
      " Pull requests",
      " \uF407 acme/api #7 open",
      "   https://github.com/acme/api/pull/7",
      " \uF419 acme/web-frontend-monorepo #1234",
      "   merged",
      "   https://github.com/acme/web-frontend",
      "   -monorepo/pull/1234",
    ]);
    // Each URL links to itself, so a terminal that can open it does.
    expect(
      lines.flat().filter((part) => part.link === "https://github.com/acme/api/pull/7"),
    ).toHaveLength(2);
  });

  it("calls an archived Thread archived, though it keeps its settled time (#688)", () => {
    const settled = { ...thread("gone"), settledAt: "2026-12-03T00:00:00Z" };
    const archived = { ...settled, archivedAt: "2026-12-04T00:00:00Z" };
    expect(text(stripLines(threadRow(settled), context(), 80))[0]).toMatch(/^ gone {2}✓ settled/);
    expect(text(stripLines(threadRow(archived), context(), 80))[0]).toMatch(/^ gone {2}○ archived/);
  });

  it("wraps each item to 2 lines and the Request to the lines left, ending a cut one in …", () => {
    const long = thread("long", {
      attach: "running",
      held: 2,
      inbox: 3,
      wake: { left: 0, budget: 5 },
      request: { text: "word ".repeat(40).trim(), minutes: 60 * 26 },
    });
    const state: FleetState = {
      loaded: true,
      threads: [long],
      attention: [item(long, "summary ".repeat(20).trim(), "hint ".repeat(30).trim())],
    };
    const lines = text(paneLines(threadRow(long), context(state), 30, 14));
    expect(lines).toEqual([
      " long  ○ idle",
      " worker · claude",
      " ◆ attached in Rex",
      "",
      " Request  from lead · 1d",
      " word word word word word",
      " word word word word word",
      " word word word word word…",
      "",
      " Needs You  i to act",
      " ! summary summary summary",
      "   summary summary summary…",
      "   hint hint hint hint hint",
      "   hint hint hint hint hint…",
    ]);
    for (const line of paneLines(threadRow(long), context(state), 30)) {
      expect(cells(line)).toBeLessThanOrEqual(29);
    }
  });

  it("fills the pane's free height with the Request, its line breaks kept (#853)", () => {
    const excerpt = [
      "Design the website.\r",
      "",
      "  ",
      "Read these:",
      "-\tthe brief, at https://example.com/a/long/path/to/the/brief",
      "- the old site",
    ].join("\n");
    const row = threadRow(
      thread("site", { request: { text: "Design the website.", excerpt, minutes: 2 } }),
    );
    const paneAt = (height?: number) => text(paneLines(row, context(), 30, height));
    const whole = [
      " site  ○ idle",
      " worker · claude",
      " headless",
      "",
      " Request  from lead · 2m",
      " Design the website.",
      "",
      " Read these:",
      " - the brief, at",
      " https://example.com/a/long/p",
      " ath/to/the/brief",
      " - the old site",
    ];
    expect(paneAt()).toEqual(whole);
    expect(paneAt(40)).toEqual(whole);
    expect(paneAt(12)).toEqual(whole);
    expect(paneAt(11)).toEqual([...whole.slice(0, 10), " ath/to/the/brief…"]);
    expect(paneAt(9)).toEqual([...whole.slice(0, 8), " - the brief, at…"]);
    expect(paneAt(7)).toEqual([...whole.slice(0, 3), ...whole.slice(4, 7), " Read these:…"]);
    // Cut at a blank line, the text before it ends in the mark.
    expect(paneAt(6)).toEqual([...whole.slice(0, 3), whole[4], " Design the website.…"]);
  });

  it("keeps the Request's own text where the row shows its summary (#854)", () => {
    const row = threadRow(
      thread("site", {
        request: { text: "Ben has asked.", summary: "Build the prototype", minutes: 2 },
      }),
    );
    expect(text(paneLines(row, context(), 48)).at(-1)).toBe(" Ben has asked.");
    expect(text(stripLines(row, context(), 80)).at(-1)).toContain("Ben has asked.");
  });

  it("keeps what needs you whole at every height, where the Request is cut at a blank line (#853)", () => {
    const asks = thread("asks", {
      request: { text: "A", excerpt: "A\nB\n\nC\n\nD\nE", minutes: 2 },
    });
    const state: FleetState = {
      loaded: true,
      threads: [asks],
      attention: [item(asks, "It failed.", "Look at it.")],
    };
    for (let height = 8; height <= 20; height += 1) {
      const lines = text(paneLines(threadRow(asks), context(state), 48, height));
      expect(lines.slice(-3), `${height} lines`).toEqual([
        " Needs You  i to act",
        " ! It failed.",
        "   Look at it.",
      ]);
    }
  });

  it("shows the first line from a Daemon that sends no excerpt (#853)", () => {
    const row = threadRow(
      thread("old", { request: { text: "Do it.", excerpt: null, minutes: 2 } }),
    );
    expect(text(paneLines(row, context(), 48)).at(-1)).toBe(" Do it.");
  });

  it("cuts the Request before what needs you, the pull requests, and the waits (#853)", () => {
    const busy: FleetThread = {
      ...thread("busy", {
        request: { text: "word ".repeat(400).trim(), minutes: 2 },
        pullRequests: [
          { repo: "a/b", number: 7, state: "open", url: "https://github.com/a/b/pull/7" },
        ],
      }),
      waits: [
        {
          id: "wait-1",
          command: ["make"],
          startedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 5_000)),
          timeoutMs: null,
          logPath: "/tmp/wait-1.log",
        },
      ],
    };
    const state: FleetState = {
      loaded: true,
      threads: [busy],
      attention: [item(busy, "summary ".repeat(6).trim(), "hint ".repeat(8).trim())],
    };
    const paneAt = (height: number) => text(paneLines(threadRow(busy), context(state), 32, height));
    const rest = (lines: ReadonlyArray<string>) => lines.filter((line) => !/^ word/.test(line));
    const words = (lines: ReadonlyArray<string>) => lines.length - rest(lines).length;
    const tall = paneAt(60);
    expect(tall).toHaveLength(60);
    // Everything but the Request is whole: 3 about the Thread, 5 pull request, 2 for the
    // Request's gap and heading, 6 for what needs you, and 3 of waits.
    expect(words(tall)).toBe(41);
    expect(words(paneAt(22))).toBe(3);
    expect(rest(paneAt(22))).toEqual(rest(tall));
    // Shorter, the gaps go, and then the Request gives way while the item keeps its lines.
    expect(words(paneAt(16))).toBe(1);
    expect(rest(paneAt(16))).toEqual(rest(tall).filter((line) => line !== ""));
  });

  it("uses a short Chat action in the strip where a full command would lose its id", () => {
    const person = thread("atlas");
    const id = "question-" + "a".repeat(36);
    const question = {
      ...item(
        person,
        "atlas asked you a question (" + id + ")",
        "Run regent answer " + id,
        "question-unanswered",
      ),
      id: "attention:request:question-unanswered:" + id,
    };
    const selected = threadRow(person);
    const info = context({ loaded: true, threads: [person], attention: [question] });
    expect(text(stripLines(selected, { ...info, chat: true }, 44)).slice(1)).toEqual([
      " ! atlas asked you a question",
      "   C review in chat · i inbox",
    ]);
    expect(text(stripLines(selected, info, 44)).at(-1)).toContain("regent answer");
  });

  it("keeps daemon text that holds newlines to its lines", () => {
    const blocked = thread("blocked", { state: "blocked-on-approval", attention: 1 });
    const state: FleetState = {
      loaded: true,
      threads: [blocked],
      attention: [item(blocked, "Bash wants approval:\nrm -rf build\n&& vp build", "Approve\nit.")],
    };
    expect(text(stripLines(threadRow(blocked), context(state), 80))).toEqual([
      " blocked  ■ needs approval  worker · claude",
      " ! Bash wants approval: rm -rf build && vp build",
      "   Approve it.",
    ]);
  });

  it("takes one line a part when the spec's wrapping is too tall, so what needs you shows", () => {
    const fix = SAMPLE.threads.find((each) => each.name === "fix-peek-scroll")!;
    expect(text(paneLines(threadRow(fix), context(), 48, 8))).toEqual([
      " fix-peek-scroll  ■ needs approval",
      " worker · claude · claude-opus-5-5",
      " headless  ⎇ regent/fix-peek-scroll",
      " Request  from lead · 31m",
      " Fix #540: peek loses its scroll position on…",
      " Needs You  i to act",
      " ! Bash wants approval: vp test run…",
      "   Approve with regent approve, or deny with…",
    ]);
    // Tall enough, it wraps as the spec does.
    expect(paneLines(threadRow(fix), context(), 48, 13)).toHaveLength(13);
  });

  it("drops hints, then items, and says how many it left out", () => {
    const fix = SAMPLE.threads.find((each) => each.name === "fix-peek-scroll")!;
    expect(text(paneLines(threadRow(fix), context(), 48, 7)).slice(5)).toEqual([
      " Needs You  i to act",
      " ! Bash wants approval: vp test run…",
    ]);
    const state: FleetState = {
      ...SAMPLE,
      attention: [
        ...SAMPLE.attention,
        item(fix, "A second item", "Its hint."),
        item(fix, "A third item", "Its hint."),
      ],
    };
    expect(text(paneLines(threadRow(fix), context(state), 48, 7)).slice(5)).toEqual([
      " Needs You  i to act",
      " +3 more",
    ]);
  });

  it("says how many settled Threads a fold holds and how to show or hide them", () => {
    const fold: SettledRow = {
      kind: "settled",
      key: "settled:regent/lead",
      project: "regent",
      parent: "lead",
      depth: 1,
      count: 2,
      collapsed: true,
    };
    expect(text(paneLines(fold, context(), 48))).toEqual([
      " ▸ 2 settled under lead",
      "",
      " Settled Threads are done for now. ⏎ shows",
      " them; u on one puts it back in play.",
    ]);
    expect(text(stripLines({ ...fold, collapsed: false }, context(), 80))).toEqual([
      " ▾ 2 settled under lead",
      " ⏎ hides them; u on one puts it back in play.",
    ]);
    expect(
      text(stripLines({ ...fold, parent: null, key: "settled:regent" }, context(), 80)),
    ).toEqual([
      " ▸ 2 settled in regent",
      " Settled Threads are done for now. ⏎ shows them; u on one puts it back in play.",
    ]);
  });
});

/** The layout with `rows` for the list at any width, and a strip of 3 rows. */
const layoutAt = (columns: number, rows: number) =>
  detailLayout({ columns, rowsAt: () => rows, stripLines: 3 });

describe("detailLayout", () => {
  it("puts the pane at 120 columns and wider, 34% of the width within 40 to 52", () => {
    expect(layoutAt(140, 10)).toEqual({
      kind: "pane",
      listWidth: 91,
      paneWidth: 48,
    });
    expect(layoutAt(120, 10)).toEqual({
      kind: "pane",
      listWidth: 78,
      paneWidth: 41,
    });
    expect(layoutAt(200, 10)).toEqual({
      kind: "pane",
      listWidth: 147,
      paneWidth: 52,
    });
    expect(layoutAt(119, 11)).toEqual({ kind: "strip" });
    expect(layoutAt(72, 11)).toEqual({ kind: "strip" });
    expect(layoutAt(71, 11)).toEqual({ kind: "none" });
  });

  it("gives the list its 8 rows first", () => {
    expect(layoutAt(140, 8).kind).toBe("pane");
    expect(layoutAt(140, 7).kind).toBe("none");
    expect(layoutAt(100, 11).kind).toBe("strip");
    expect(layoutAt(100, 10).kind).toBe("none");
    // The rows are counted at the list's width, where a status line may wrap onto more.
    const widths: Array<number> = [];
    detailLayout({ columns: 140, stripLines: 3, rowsAt: (width) => (widths.push(width), 8) });
    expect(widths).toEqual([91]);
  });
});
