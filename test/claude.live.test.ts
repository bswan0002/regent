/**
 * The Real-harness contract suite for Claude (#16; attach #10; headless birth #208): the real CLI, daemon,
 * Rex, Claude Code, and the installed regent plugin, on Haiku, in a trusted temp project under
 * `~/Dev`. Opt-in: `vp run test:live` (see `liveFixture.ts`). It needs `regent doctor` to pass.
 *
 * - Round trip: born headless, with no Rex session → headless turn → attach → a Message on the
 *   channel wakes the idle TUI → the user types a turn → `/exit` detaches → headless turn on the same
 *   session. Every model request has one system-prompt-and-tools shape (the turn spike's
 *   `shapeHash` check), and the transcript is linear (the handoff spike's `chain` check).
 * - Hook events arrive on the socket in both modes: Claude's Turn ledger comes from the
 *   plugin's hooks headless and attached alike (ADR-0007), so each turn `show` records, with
 *   its origin, is hook events the daemon received.
 * - `regent create --attach` births a Thread in an attached TUI; closing its Rex window mid-turn
 *   detaches it, and the turn continues headless.
 * - Steer and interrupt, headless, with a steer sent as the turn opens (#65).
 * - A headless turn lists an artifact tool (#207). It publishes nothing: a publish would create
 *   an artifact on the user's account.
 * - A Thread in a folder Claude does not trust runs its first turn headless, with no attention
 *   item: the trust dialog only ever blocked a TUI.
 * - After `/compact`, a child serving a Request gets regent's context reminder from the
 *   `SessionStart` hook (#52), and its Request stays open.
 * - An agent in one project calls `regent_create` with `parent` naming a Thread in another
 *   (#226): the child is created there, and its Reply wakes that parent, not the caller.
 *
 * `projectless.test.ts` owns a Thread outside any project, and `rexLayout.test.ts` where the
 * default layout opens its TUI.
 */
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

/**
 * The tools that publish an artifact: the built-in one, and the `claude-artifacts` MCP server's,
 * which Claude Code 2.1.337 lists instead for a login it has moved to the server. The server's
 * tool is a leading one, so it is listed even while the server is still connecting.
 */
const ARTIFACT_PUBLISHERS: ReadonlyArray<string> = [
  "Artifact",
  "mcp__claude-artifacts__publish_version",
];

const sleepTurn = (seconds: number) =>
  `Run the shell command \`sleep ${seconds}\` with your Bash tool, in the foreground (not in the background), then reply with just: slept`;

describe.skipIf(!LIVE)("Claude, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("claude");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "is born headless with no Rex session, attaches, wakes on the channel, and detaches back to headless",
    async () => {
      const root = live.project("roundtrip", CLAUDE);
      const created = await live.regent(
        "create",
        "--project",
        "roundtrip",
        "--name",
        "roundtrip",
        "Reply with just: born",
      );
      const ref = `roundtrip:${created.thread.name}`;
      // Born headless: its first turn ran in the Agent SDK, and no Rex session opened for it.
      await live.turnEnded(ref, undefined);
      const born = await live.show(ref);
      expect(born).toMatchObject({ mode: "headless", lease: { holder: "headless" } });
      expect(born.recentTurns).toMatchObject([{ status: "completed", origin: "regent" }]);
      expect(rexSessionsFor(created.thread.id)).toEqual([]);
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

      // Attach. The user types a turn in the idle TUI, and its hooks reach the socket.
      expect(await live.regent("attach", ref)).toMatchObject({ outcome: "attaching" });
      const attached = await live.attached(ref);
      expect(attached.session.current).toBe(session);
      const block: string = attached.attach.block;
      mark = await live.mark(ref);
      typeInto(block, "Reply with just: typed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "human",
      });

      // The channel wakes the idle TUI.
      mark = await live.mark(ref);
      expect(await live.regent("send", ref, "Reply with just: pong")).toMatchObject({
        outcome: "woke",
      });
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      expect((await live.show(ref)).recentMessages[0]).toMatchObject({ status: "delivered" });

      // /exit detaches it, idle; the next Message resumes the same session headless.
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
      // attached TUI's requests record it too, and bring the tool list in line with the TUI's
      // own tools through deltas (`docs/research/sdk-birth-parity-2.1.334.md`).
      expect(requests[0]!.querySource).toBe("sdk");
      expect(new Set(requests.map((row) => row.shapeHash)).size).toBe(1);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "is born attached, and continues headless when its window closes mid-turn",
    async () => {
      const root = live.project("attached", CLAUDE);
      const created = await live.regent(
        "create",
        "--project",
        "attached",
        "--name",
        "attached",
        "--attach",
      );
      expect(created.attached).toMatchObject({ outcome: "attaching" });
      const ref = `attached:${created.thread.name}`;
      const attached = await live.attached(ref);
      const session: string = attached.session.current;

      typeInto(
        attached.attach.block,
        "Count from 1 to 400, one number per line, in plain text. Do not use any tools.",
      );
      await live.turnOpened(ref, undefined);
      // Closing the Rex window hangs up the TUI and its wrapper (#9).
      rex("window", "close", "-s", live.rexSession, created.thread.name);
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
    "counts a prompt typed just after a channel turn as the user's",
    async () => {
      live.project("typed", CLAUDE);
      // The first Message opens with the role's block, markup and quotes included, and the hook's
      // prompt must hold that stored text verbatim for the turn to be regent's (#411).
      live.appendProject(
        "typed",
        `[roles.general]\ninstructions = """\nKeep every reply short & plain.\nNever wrap a reply in <tags> or "quotes".\n"""\n`,
      );
      const created = await live.regent(
        "create",
        "--project",
        "typed",
        "--name",
        "typed",
        "--attach",
      );
      const ref = `typed:${created.thread.name}`;
      const block: string = (await live.attached(ref)).attach.block;
      let mark = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: pong");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      expect((await live.show(ref)).recentMessages[0]).toMatchObject({ status: "delivered" });
      mark = await live.mark(ref);
      typeInto(block, "Reply with just: typed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "human",
      });
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "steers and interrupts a headless turn",
    async () => {
      live.project("steer", CLAUDE);
      const created = await live.regent("create", "--project", "steer", "Reply with just: ready");
      const ref = `steer:${created.thread.name}`;
      await live.turnEnded(ref, undefined);
      await live.steerEarly(ref, sleepTurn);
      await live.steerAndInterrupt(ref, sleepTurn);
    },
    SCENARIO_TIMEOUT,
  );

  // Claude Code serves artifacts as the built-in `Artifact` tool or, from 2.1.337 for a login it
  // moves, as the `claude-artifacts` MCP server; either one publishes (#207, #573).
  it(
    "lists an artifact tool in a headless turn",
    async () => {
      live.project("artifacts", CLAUDE);
      const created = await live.regent("create", "--project", "artifacts", "Reply with just: ok");
      const ref = `artifacts:${created.thread.name}`;
      expect(await live.turnEnded(ref, undefined)).toMatchObject({ status: "completed" });
      const detail = await live.show(ref);
      const rows = claudeRows(detail.cwd, detail.session.current);
      expect(
        new Set(rows.filter((row) => row.type === "api-request").map((row) => row.querySource)),
      ).toEqual(new Set(["sdk"]));
      expect(
        claudeListedTools(rows).filter((tool) => ARTIFACT_PUBLISHERS.includes(tool)),
      ).not.toEqual([]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "is born headless in a folder Claude does not trust, with no attention item",
    async () => {
      live.project("untrusted", CLAUDE, "/private/tmp");
      const created = await live.regent(
        "create",
        "--project",
        "untrusted",
        "Reply with just: headless",
      );
      const ref = `untrusted:${created.thread.name}`;
      await expect.poll(async () => (await live.latestTurn(ref))?.status, POLL).toBe("completed");
      const items = (await live.regent("inbox")).items as Array<{
        readonly item?: { readonly thread: string | null };
        readonly message?: { readonly from: string };
      }>;
      // Only its Reply, which a human create sends to the Inbox (#830): no trust prompt.
      expect(
        items.filter((entry) => entry.item?.thread === ref || entry.message?.from === ref),
      ).toEqual([
        {
          kind: "message",
          message: expect.objectContaining({ id: `reply:${created.requestId}` }),
          item: expect.objectContaining({ kind: "message-to-human" }),
        },
      ]);
      expect(rexSessionsFor(created.thread.id)).toEqual([]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "puts a serving child's Request back into its context after /compact",
    async () => {
      live.project("compact", CLAUDE);
      // A manual permission mode holds the child's turn on an approval, so its Request is open.
      const spawned = await live.regent(
        "create",
        "--project",
        "compact",
        "--name",
        "compact",
        "--permission-mode",
        "manual",
        "Create the file c.txt containing the word done, with your Write tool. Then reply: done",
      );
      const ref = "compact:compact";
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
        expect.stringContaining(`You are serving Request ${spawned.requestId} from the human.`),
      ]);
      expect(contexts[0]).toContain("[regent: Your context was compacted.");
      // The /compact turn said nothing, so it is not the Reply.
      expect((await live.regent("requests")).requests).toEqual([
        expect.objectContaining({ id: spawned.requestId, state: "open" }),
      ]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "creates under another project's Thread, whose Reply wakes that parent with the notice",
    async () => {
      live.project("from", CLAUDE);
      live.project("to", CLAUDE);
      const lead = await live.regent("create", "--project", "to", "--name", "lead");
      const impl = await live.regent(
        "create",
        "--project",
        "from",
        "--name",
        "impl",
        'Call your regent_create tool exactly once, with parent "to:lead" and task "Reply with just: hello from the child". Then reply with just: created',
      );
      await live.turnEnded("from:impl", undefined);
      const implTurns = (await live.show("from:impl")).recentTurns.length;

      // The child is created in the parent's project, and the caller is its creator.
      const childOf = async () =>
        (await live.regent("list", "--project", "to")).threads.find(
          (thread: any) => thread.parent === lead.thread.id,
        );
      await expect.poll(childOf, POLL).toBeDefined();
      const child = await childOf();
      expect(child).toMatchObject({ project: "to", creator: impl.thread.id, harness: "claude" });

      // Its Reply wakes the parent.
      await live.turnEnded("to:lead", undefined);
      const woken = await live.show("to:lead");
      expect(woken.recentTurns[0]).toMatchObject({ status: "completed", origin: "regent" });
      expect(woken.recentMessages).toContainEqual(
        expect.objectContaining({
          senderThreadId: child.id,
          body: expect.stringContaining("hello from the child"),
          status: "delivered",
        }),
      );
      // The quiet notice never woke the parent: it came with the Reply's turn (#227).
      expect(woken.recentTurns).toHaveLength(1);
      expect(woken.recentMessages).toContainEqual(
        expect.objectContaining({
          senderThreadId: impl.thread.id,
          body: expect.stringContaining(`created your child "${child.name}"`),
          status: "delivered",
        }),
      );
      const requests = (await live.regent("requests", "--all")).requests;
      expect(requests).toContainEqual(
        expect.objectContaining({ requester: "to:lead", state: "replied" }),
      );
      // The caller gets nothing.
      expect((await live.show("from:impl")).recentTurns.length).toBe(implTurns);
    },
    SCENARIO_TIMEOUT,
  );
});
