/**
 * An interrupted turn in an attached Claude TUI (#494), live: the real CLI, daemon, Rex, Claude
 * Code, and the installed regent plugin, whose `Interrupt` hook ends the turn. Opt-in: `vp run
 * test:live` (see `liveFixture.ts`). It needs `regent doctor` to pass, and Claude Code 2.1.335 or
 * later, which fires `Interrupt`.
 *
 * An attached lead runs a turn the user typed, held at a permission prompt, and a child it
 * delegated to replies meanwhile, so the Reply waits. Esc, sent through Rex, cancels the prompt
 * and so interrupts the lead's turn: the turn ends, and the Reply wakes the lead in a new turn.
 * Before #494 the turn stayed open until the user's next prompt, and the Reply waited with it.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLEANUP_TIMEOUT,
  CLAUDE_MODEL,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  rex,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

const CLAUDE = { harness: "claude", model: CLAUDE_MODEL } as const;

describe.skipIf(!LIVE)("An interrupted attached Claude turn, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("interrupt");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "ends at Esc, and a child's Reply that waited for it wakes the Thread",
    async () => {
      live.project("irq", CLAUDE);
      // Claude asks before it runs a shell command.
      live.appendProject("irq", `[roles.general]\npermission_mode = "default"\n`);
      await live.regent("new", "--project", "irq", "--name", "lead", "--attach");
      const ref = "irq/lead";
      const block: string = (await live.attached(ref)).attach.block;

      // The Bash call waits at Claude's permission prompt, which holds the turn open however long
      // the child takes. A long `sleep` did not: Haiku sometimes ended the turn without it.
      typeInto(
        block,
        "Run the shell command `touch irq-check` with your Bash tool, then reply with just: done",
      );
      await live.turnOpened(ref, undefined);
      const stopped = await live.mark(ref);

      await live.regent(
        "delegate",
        "--project",
        "irq",
        "--parent",
        ref,
        "--name",
        "kid",
        "Reply with just: hello from the kid",
      );
      const kid = await live.show("irq/kid");
      const reply = async () =>
        (await live.show(ref)).recentMessages.find(
          (message: any) => message.senderThreadId === kid.id,
        );
      // The Reply waits behind the lead's running turn.
      await expect.poll(reply, POLL).toMatchObject({ status: "pending" });
      expect(await live.latestTurn(ref)).toMatchObject({ id: stopped, status: "open" });

      await expect
        .poll(() => rex("capture", "-s", block, "-b", block, "--trim"), POLL)
        .toMatch(/Do you want to proceed\?/);
      rex("send-key", "-s", block, "-b", block, "Escape");
      // The interrupted turn ends, and the Reply starts the next one.
      const woken = await live.turnEnded(ref, stopped);
      expect(woken).toMatchObject({ origin: "regent", status: "completed" });
      const detail = await live.show(ref);
      expect(detail.recentTurns.find((turn: any) => turn.id === stopped)).toMatchObject({
        origin: "human",
        status: "interrupted",
      });
      expect(await reply()).toMatchObject({
        body: expect.stringContaining("hello from the kid"),
        status: "delivered",
      });
    },
    SCENARIO_TIMEOUT,
  );
});
