/**
 * The Real-Harness contract suite for Claude (#16; birth #11, Attach #10): the real CLI, Daemon,
 * Rex, Claude Code, and the installed regent plugin, on Haiku, in a trusted temp Project under
 * `~/Dev`. Opt-in: `pnpm test:live` (see `liveFixture.ts`). It needs `regent doctor` to pass.
 *
 * - Round trip: born in a hidden TUI → Headless turn → Attach → a Message on the channel Wakes
 *   the idle TUI → Ben types a turn → `/exit` Detaches → Headless turn on the same session. Every
 *   model request has one system-prompt-and-tools shape (the turn spike's `shapeHash` check),
 *   and the transcript is linear (the handoff spike's `chain` check).
 * - Hook events arrive on the socket in both Modes: Claude's Turn ledger comes from the
 *   plugin's hooks Headless and Attached alike (ADR-0007), so each turn `show` records, with
 *   its origin, is hook events the Daemon received.
 * - `regent new --attach` births a Thread in an Attached TUI; closing its Rex window mid-turn
 *   Detaches it, and the turn continues Headless.
 * - Steer and interrupt, Headless, with a steer sent as the turn opens (#65).
 * - A Headless turn lists an artifact tool (#207). It publishes nothing: a publish would create
 *   an artifact on Ben's account.
 * - A Thread in a folder Claude does not trust falls back to born Headless.
 * - After `/compact`, a Child serving a Request gets regent's context reminder from the
 *   `SessionStart` hook (#52), and its Request stays open.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  birthSessionOpen,
  CLEANUP_TIMEOUT,
  CLAUDE_MODEL,
  claudeChain,
  claudeListedTools,
  claudeRows,
  claudeToolsBySource,
  LINEAR,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  rex,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

const CLAUDE = { harness: "claude", model: CLAUDE_MODEL } as const;

const sleepTurn = (seconds: number) =>
  `Run the shell command \`sleep ${seconds}\` with your Bash tool, in the foreground (not in the background), then reply with just: slept`;

describe.skipIf(!LIVE)("Claude, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("claude");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "is born in a hidden TUI, Attaches, wakes on the channel, and Detaches back to Headless",
    async () => {
      const root = live.project("roundtrip", CLAUDE);
      const created = await live.regent(
        "new",
        "--project",
        "roundtrip",
        "--name",
        "roundtrip",
        "Reply with just: born",
      );
      const ref = `roundtrip/${created.name}`;
      // Born: its first turn ended in the hidden TUI, which then let the Lease go.
      await live.turnEnded(ref, undefined);
      await expect.poll(async () => (await live.show(ref)).lease, POLL).toBeNull();
      const born = await live.show(ref);
      expect(born.recentTurns).toMatchObject([{ status: "completed", origin: "regent" }]);
      expect(birthSessionOpen(created.id)).toBe(false);
      const session: string = born.session.current;

      // Headless: the turn's hooks reach the socket.
      let mark = await live.mark(ref);
      await live.regent("send", ref, "What exactly did you reply last time? Answer in one word.");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      expect(await live.show(ref)).toMatchObject({
        mode: "headless",
        lease: { holder: "headless" },
        session: { current: session },
      });

      // Attach. Ben types a turn in the idle TUI, and its hooks reach the socket.
      expect(await live.regent("attach", ref)).toMatchObject({ outcome: "attaching" });
      const attached = await live.attached(ref);
      expect(attached.session.current).toBe(session);
      const block: string = attached.attach.block;
      mark = await live.mark(ref);
      typeInto(block, "Reply with just: typed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({ status: "completed", origin: "ben" });

      // The channel Wakes the idle TUI.
      mark = await live.mark(ref);
      expect(await live.regent("send", ref, "Reply with just: pong")).toMatchObject({
        outcome: "woke",
      });
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      expect((await live.show(ref)).recentMessages[0]).toMatchObject({ status: "delivered" });

      // /exit Detaches it, idle; the next Message resumes the same session Headless.
      typeInto(block, "/exit");
      await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
      expect((await live.show(ref)).turnState).toBe("idle");
      mark = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: back");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      expect(await live.show(ref)).toMatchObject({
        lease: { holder: "headless" },
        session: { current: session },
      });

      const rows = claudeRows(root, session);
      expect(claudeChain(rows)).toEqual(LINEAR);
      const requests = rows.filter((row) => row.type === "api-request");
      expect(new Set(requests.map((row) => row.querySource))).toEqual(
        new Set(["repl_main_thread", "sdk"]),
      );
      expect(new Set(requests.map((row) => row.shapeHash)).size).toBe(1);
      // The session keeps the tool set of whichever side created it, so the TUI must have made
      // the first request, and the Headless turns must send the TUI's tools. Which tools a Claude
      // Code release ships varies, so compare the sets rather than naming tools (#153). The
      // `shapeHash` check above may imply this, but what Claude Code hashes is undocumented.
      expect(requests[0]!.querySource).toBe("repl_main_thread");
      const toolsBySource = claudeToolsBySource(rows);
      expect(toolsBySource.get("repl_main_thread")!.length).toBeGreaterThan(0);
      expect(toolsBySource.get("sdk")).toEqual(toolsBySource.get("repl_main_thread"));
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "is born Attached, and continues Headless when its window closes mid-turn",
    async () => {
      const root = live.project("attached", CLAUDE);
      const created = await live.regent(
        "new",
        "--project",
        "attached",
        "--name",
        "attached",
        "--attach",
      );
      expect(created.attach).toMatchObject({ outcome: "attaching" });
      const ref = `attached/${created.name}`;
      const attached = await live.attached(ref);
      const session: string = attached.session.current;

      typeInto(
        attached.attach.block,
        "Count from 1 to 400, one number per line, in plain text. Do not use any tools.",
      );
      await live.turnOpened(ref, undefined);
      // Closing the Rex window hangs up the TUI and its wrapper (#9).
      rex("window", "close", "-s", live.rexSession, created.name);
      await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
      await expect
        .poll(async () => (await live.latestTurn(ref))?.origin, POLL)
        .toBe("continuation");
      await expect.poll(async () => (await live.latestTurn(ref)).status, POLL).toBe("completed");
      expect((await live.show(ref)).session.current).toBe(session);
      expect(claudeChain(claudeRows(root, session))).toEqual(LINEAR);
    },
    SCENARIO_TIMEOUT,
  );

  // Claude Code fires no UserPromptSubmit for a prompt typed while its Stop hooks run (#58).
  it(
    "counts a prompt typed just after a channel turn as Ben's",
    async () => {
      live.project("typed", CLAUDE);
      const created = await live.regent("new", "--project", "typed", "--name", "typed", "--attach");
      const ref = `typed/${created.name}`;
      const block: string = (await live.attached(ref)).attach.block;
      let mark = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: pong");
      await live.turnEnded(ref, mark);
      mark = await live.mark(ref);
      typeInto(block, "Reply with just: typed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({ status: "completed", origin: "ben" });
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "steers and interrupts a Headless turn",
    async () => {
      live.project("steer", CLAUDE);
      const created = await live.regent(
        "new",
        "--project",
        "steer",
        "--born",
        "headless",
        "Reply with just: ready",
      );
      const ref = `steer/${created.name}`;
      await live.turnEnded(ref, undefined);
      await live.steerEarly(ref, sleepTurn);
      await live.steerAndInterrupt(ref, sleepTurn);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "lists an artifact tool in a Headless turn",
    async () => {
      live.project("artifacts", CLAUDE);
      const created = await live.regent(
        "new",
        "--project",
        "artifacts",
        "--born",
        "headless",
        "Reply with just: ok",
      );
      const ref = `artifacts/${created.name}`;
      expect(await live.turnEnded(ref, undefined)).toMatchObject({ status: "completed" });
      const detail = await live.show(ref);
      const rows = claudeRows(detail.cwd, detail.session.current);
      expect(
        new Set(rows.filter((row) => row.type === "api-request").map((row) => row.querySource)),
      ).toEqual(new Set(["sdk"]));
      expect(claudeListedTools(rows)).toContain("Artifact");
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "falls back to born Headless in a folder Claude does not trust",
    async () => {
      live.project("untrusted", CLAUDE, "/private/tmp");
      const created = await live.regent(
        "new",
        "--project",
        "untrusted",
        "Reply with just: headless",
      );
      const ref = `untrusted/${created.name}`;
      await expect.poll(async () => (await live.latestTurn(ref))?.status, POLL).toBe("completed");
      const items = (await live.regent("attention")).items;
      expect(items).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "birth-fallback", thread: ref })]),
      );
      expect(birthSessionOpen(created.id)).toBe(false);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "puts a serving Child's Request back into its context after /compact",
    async () => {
      live.project("compact", CLAUDE);
      // A manual Permission mode holds the Child's turn on an Approval, so its Request is open.
      const delegated = await live.regent(
        "delegate",
        "--project",
        "compact",
        "--name",
        "compact",
        "--born",
        "headless",
        "--permission-mode",
        "manual",
        "Create the file c.txt containing the word done, with your Write tool. Then reply: done",
      );
      const ref = "compact/compact";
      await expect
        .poll(async () => (await live.show(ref)).turnState, POLL)
        .toBe("blocked-on-approval");
      const mark = await live.mark(ref);
      await live.regent("send", ref, "--mode", "interrupt", "/compact");
      await live.turnEnded(ref, mark, 1);
      const detail = await live.show(ref);
      const contexts = claudeRows(detail.cwd, detail.session.current)
        .filter((row) => row.attachment?.type === "hook_additional_context")
        .flatMap((row) => row.attachment.content as Array<string>);
      expect(contexts).toEqual([
        expect.stringContaining(`You are serving Request ${delegated.requestId} from the human.`),
      ]);
      expect(contexts[0]).toContain("[regent: Your context was compacted.");
      // The /compact turn said nothing, so it is not the Reply.
      expect((await live.regent("requests")).requests).toEqual([
        expect.objectContaining({ id: delegated.requestId, state: "open" }),
      ]);
    },
    SCENARIO_TIMEOUT,
  );
});
