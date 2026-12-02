/**
 * The Real-Harness contract suite for Claude (#16; Attach #10; Headless birth #208): the real CLI, Daemon,
 * Rex, Claude Code, and the installed regent plugin, on Haiku, in a trusted temp Project under
 * `~/Dev`. Opt-in: `vp run test:live` (see `liveFixture.ts`). It needs `regent doctor` to pass.
 *
 * - Round trip: born Headless, with no Rex session → Headless turn → Attach → a Message on the
 *   channel Wakes the idle TUI → Ben types a turn → `/exit` Detaches → Headless turn on the same
 *   session. Every model request has one system-prompt-and-tools shape (the turn spike's
 *   `shapeHash` check), and the transcript is linear (the handoff spike's `chain` check).
 * - Hook events arrive on the socket in both Modes: Claude's Turn ledger comes from the
 *   plugin's hooks Headless and Attached alike (ADR-0007), so each turn `show` records, with
 *   its origin, is hook events the Daemon received.
 * - `regent new --attach` births a Thread in an Attached TUI; closing its Rex window mid-turn
 *   Detaches it, and the turn continues Headless.
 * - Steer and interrupt, Headless, with a steer sent as the turn opens (#65).
 * - A Headless turn lists an artifact tool (#207). It publishes nothing: a publish would create
 *   an artifact on Ben's account.
 * - A Thread in a folder Claude does not trust runs its first turn Headless, with no Attention
 *   item: the trust dialog only ever blocked a TUI.
 * - After `/compact`, a Child serving a Request gets regent's context reminder from the
 *   `SessionStart` hook (#52), and its Request stays open.
 * - An agent in one Project calls `regent_delegate` with `parent` naming a Thread in another
 *   (#226): the Child is created there, and its Reply Wakes that Parent, not the caller.
 * - Delegated in a scratch folder outside every Project (#240), a Thread has no Project, runs
 *   there, and its Reply reaches Ben's Inbox.
 * - A Thread outside any Project Attaches (#241): the default Layout opens its TUI right after the
 *   Origin's tab, in the Origin's own Rex session, in the Thread's folder.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Makes a scratch folder under ~/Dev, which Claude trusts.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLEANUP_TIMEOUT,
  CLAUDE_MODEL,
  claudeChain,
  claudeListedTools,
  claudeRows,
  LINEAR,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  rex,
  rexSessionsFor,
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
    "is born Headless with no Rex session, Attaches, wakes on the channel, and Detaches back to Headless",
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
      // Born Headless: its first turn ran in the Agent SDK, and no Rex session opened for it.
      await live.turnEnded(ref, undefined);
      const born = await live.show(ref);
      expect(born).toMatchObject({ mode: "headless", lease: { holder: "headless" } });
      expect(born.recentTurns).toMatchObject([{ status: "completed", origin: "regent" }]);
      expect(rexSessionsFor(created.id)).toEqual([]);
      const session: string = born.session.current;
      expect(claudeRows(root, session).find((row) => row.type === "api-request")?.querySource).toBe(
        "sdk",
      );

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
      // The Agent SDK made the first request, so its shape is the session's for life: the
      // Attached TUI's requests record it too, and bring the tool list in line with the TUI's
      // own tools through deltas (`docs/research/sdk-birth-parity-2.1.334.md`).
      expect(requests[0]!.querySource).toBe("sdk");
      expect(new Set(requests.map((row) => row.shapeHash)).size).toBe(1);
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
      const created = await live.regent("new", "--project", "steer", "Reply with just: ready");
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
      const created = await live.regent("new", "--project", "artifacts", "Reply with just: ok");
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
    "is born Headless in a folder Claude does not trust, with no Attention item",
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
      const items = (await live.regent("attention")).items as Array<{ thread: string | null }>;
      expect(items.filter((item) => item.thread === ref)).toEqual([]);
      expect(rexSessionsFor(created.id)).toEqual([]);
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

  it(
    "runs outside any Project in a scratch folder, and Replies",
    async () => {
      const scratch = live.scratch();
      const delegated = await live.regentIn(
        scratch,
        "delegate",
        "--harness",
        "claude",
        "--model",
        CLAUDE_MODEL,
        "--name",
        "loose",
        "Reply with just: hello from nowhere",
      );
      expect(delegated.thread).toMatchObject({ project: "~", name: "loose", cwd: scratch });
      const replied = async () =>
        (await live.regent("requests", "--all")).requests.find(
          (request: any) => request.id === delegated.requestId,
        )?.state;
      await expect.poll(replied, POLL).toBe("replied");
      const inbox = (await live.regent("inbox", "--all")).messages;
      expect(inbox).toContainEqual(
        expect.objectContaining({
          from: "~/loose",
          body: expect.stringContaining("hello from nowhere"),
        }),
      );
      const shown = await live.show("~/loose");
      expect(shown).toMatchObject({ project: "~", cwd: scratch, harness: "claude" });
      expect(rexSessionsFor(delegated.thread.id)).toEqual([]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "Attaches a Thread outside any Project right after its Origin, in the Origin's Rex session",
    async () => {
      // Under ~/Dev, which Claude trusts, so no trust dialog stands in front of the TUI.
      const scratch = live.scratch(NodePath.join(NodeOS.homedir(), "Dev"));
      const origin = live.origin();
      const created = await live.regentIn(
        scratch,
        "new",
        "--harness",
        "claude",
        "--model",
        CLAUDE_MODEL,
        "--name",
        "adrift",
        "Reply with just: adrift",
      );
      expect(created).toMatchObject({ project: "~", cwd: scratch });
      const ref = "~/adrift";
      await live.turnEnded(ref, undefined);

      const dryRun = await live.regent("attach", ref, "--rex-block", origin, "--dry-run");
      expect(dryRun).toMatchObject({
        layout: { kind: "default" },
        request: { project: null, cwd: scratch, origin: { block: origin } },
      });
      expect(await live.regent("attach", ref, "--rex-block", origin)).toMatchObject({
        outcome: "attaching",
        rexSession: null,
      });
      const attached = await live.attached(ref);
      const placeOf = (block: string) =>
        JSON.parse(rex("block", "inspect", "-s", block, block, "--json"));
      const tui = placeOf(attached.attach.block);
      const originPlace = placeOf(origin);
      expect(tui.session_id).toBe(originPlace.session_id);
      const windows: Array<string> = JSON.parse(
        rex("window", "ls", "-s", originPlace.session_id, "--json"),
      ).windows.map((window: { window_id: string }) => window.window_id);
      expect(windows.indexOf(tui.block.window_id)).toBe(
        windows.indexOf(originPlace.block.window_id) + 1,
      );

      typeInto(attached.attach.block, "/exit");
      await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "delegates under another Project's Thread, whose Reply Wakes that Parent with the notice",
    async () => {
      live.project("from", CLAUDE);
      live.project("to", CLAUDE);
      const lead = await live.regent("new", "--project", "to", "--name", "lead");
      const impl = await live.regent(
        "new",
        "--project",
        "from",
        "--name",
        "impl",
        'Call your regent_delegate tool exactly once, with parent "to/lead" and task "Reply with just: hello from the child". Then reply with just: delegated',
      );
      await live.turnEnded("from/impl", undefined);
      const implTurns = (await live.show("from/impl")).recentTurns.length;

      // The Child is created in the Parent's Project, and the caller is its Creator.
      const childOf = async () =>
        (await live.regent("list", "--project", "to")).threads.find(
          (thread: any) => thread.parent === lead.id,
        );
      await expect.poll(childOf, POLL).toBeDefined();
      const child = await childOf();
      expect(child).toMatchObject({ project: "to", creator: impl.id, harness: "claude" });

      // Its Reply Wakes the Parent.
      await live.turnEnded("to/lead", undefined);
      const woken = await live.show("to/lead");
      expect(woken.recentTurns[0]).toMatchObject({ status: "completed", origin: "regent" });
      expect(woken.recentMessages).toContainEqual(
        expect.objectContaining({
          senderThreadId: child.id,
          body: expect.stringContaining("hello from the child"),
          status: "delivered",
        }),
      );
      // The quiet notice never Woke the Parent: it came with the Reply's turn (#227).
      expect(woken.recentTurns).toHaveLength(1);
      expect(woken.recentMessages).toContainEqual(
        expect.objectContaining({
          senderThreadId: impl.id,
          body: expect.stringContaining(`created your Child "${child.name}"`),
          status: "delivered",
        }),
      );
      const requests = (await live.regent("requests", "--all")).requests;
      expect(requests).toContainEqual(
        expect.objectContaining({ requester: "to/lead", state: "replied" }),
      );
      // The caller gets nothing.
      expect((await live.show("from/impl")).recentTurns.length).toBe(implTurns);
    },
    SCENARIO_TIMEOUT,
  );
});
