/**
 * The Real-Harness contract suite for pi (#16; Attach #9): the real CLI, Daemon, Rex, pi, and
 * regent's pi extension, on the user's default pi model, in a trusted temp Project under `~/Dev`.
 * pi loads none of the user's own extensions, whose handlers can hold a turn open (#396; `liveFixture.ts`).
 * Opt-in: `vp run test:live` (see `liveFixture.ts`).
 *
 * One Thread, born Headless, makes the round trip: Headless turns,
 * steered and interrupted → Attach → a Message Wakes the idle TUI → the user types a turn, which is
 * then steered and interrupted → `/quit` Detaches → a Headless turn on the same session file,
 * which stays linear (the handoff spike's `pichain` check).
 *
 * Hook events on the socket: Attached, the extension is the Turn ledger, so the turns `show`
 * records are its reports. Headless, the Driver keeps the ledger from RPC and the extension
 * only links the agent's tools to the Daemon, so the check is a `regent_send` the agent makes
 * to the user, which arrives over the socket.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLEANUP_TIMEOUT,
  LINEAR,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piChain,
  piDefaultModel,
  piTurnInput,
  POLL,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

// The turn can end before the sleep does, steered or not (#65): an `exec` tool that yields
// (a Codex-style one with `yield_time_ms`, as some pi packages add) leaves the command running in
// a shell session, and the model ends its turn to wait for the completion report.
const sleepTurn = (seconds: number) =>
  `Run the shell command \`sleep ${seconds}\` with your bash tool, then reply with just: slept`;

describe.skipIf(!LIVE)("pi, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("pi");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "makes the Headless → Attach → Detach → Headless round trip on one linear session",
    async () => {
      live.project("roundtrip", { harness: "pi", model: piDefaultModel() });
      const created = await live.regent(
        "new",
        "--project",
        "roundtrip",
        "--name",
        "roundtrip",
        "Use your regent_send tool once to send the human the text: ping. Then reply with just: sent",
      );
      const ref = `roundtrip/${created.name}`;
      expect(await live.turnEnded(ref, undefined)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      const session: string = (await live.show(ref)).session.current;
      // Headless, the extension reached the socket: the agent found the human address on its own.
      const inbox = await live.regent("inbox");
      expect(inbox.messages, JSON.stringify(inbox)).toEqual([
        expect.objectContaining({ from: ref, body: expect.stringContaining("ping") }),
      ]);

      await live.steerAndInterrupt(ref, sleepTurn);

      // Attach, then a Message Wakes the idle TUI.
      expect(await live.regent("attach", ref)).toMatchObject({ outcome: "attaching" });
      const attached = await live.attached(ref);
      expect(attached.session.current).toBe(session);
      const block: string = attached.attach.block;
      let mark = await live.mark(ref);
      expect(await live.regent("send", ref, "Reply with just: woken")).toMatchObject({
        outcome: "woke",
      });
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "regent",
        finalText: "woken",
      });

      // The user types a turn; the extension reports it.
      mark = await live.mark(ref);
      typeInto(block, "Reply with just: typed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "human",
        finalText: "typed",
      });

      await live.steerAndInterrupt(ref, sleepTurn);

      // /quit Detaches it, idle; the next Message resumes the same session Headless.
      typeInto(block, "/quit");
      await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
      expect(await live.show(ref)).toMatchObject({ turnState: "idle", attach: null });
      mark = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: back");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        finalText: "back",
      });
      expect(await live.show(ref)).toMatchObject({
        lease: { holder: "headless" },
        session: { current: session },
      });
      expect(piChain(session)).toEqual({ ...LINEAR, headers: 1 });
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "hands the quiet notice to a turn the user types in the Attached TUI, without a turn of its own",
    async () => {
      const model = piDefaultModel();
      live.project("noticeto", { harness: "pi", model });
      live.project("noticefrom", { harness: "pi", model });
      await live.regent("new", "--project", "noticeto", "--name", "lead", "Reply with just: ready");
      await live.turnEnded("noticeto/lead", undefined);
      expect(await live.regent("attach", "noticeto/lead")).toMatchObject({ outcome: "attaching" });
      const block: string = (await live.attached("noticeto/lead")).attach.block;
      const mark = await live.mark("noticeto/lead");

      // The Child sleeps, so its Reply cannot Wake the Parent before the user types.
      const impl = await live.regent(
        "new",
        "--project",
        "noticefrom",
        "--name",
        "impl",
        'Call your regent_delegate tool exactly once, with parent "noticeto/lead" and task "Run the shell command `sleep 600` with your bash tool, then reply with just: done". Then reply with just: delegated',
      );
      await expect.poll(async () => (await live.show("noticeto/lead")).inboxCount, POLL).toBe(1);
      expect(await live.mark("noticeto/lead")).toBe(mark);

      // pi puts the notice into the turn the user typed (#231). The check reads the turn's input from
      // pi's session file, not the model's reply: a reply that judged whether the notice came
      // depended on the model (#369).
      const typed = "Reply with just: typed";
      typeInto(block, typed);
      expect(await live.turnEnded("noticeto/lead", mark)).toMatchObject({
        status: "completed",
        origin: "human",
      });
      const lead = await live.show("noticeto/lead");
      const input = piTurnInput(lead.session.current, typed);
      expect(input[0], JSON.stringify(input)).toBe(`user: ${typed}`);
      expect(input, JSON.stringify(input)).toContainEqual(
        expect.stringMatching(/^custom:regent: .*created your Child/s),
      );
      expect(lead.inboxCount).toBe(0);
      expect(lead.recentMessages).toContainEqual(
        expect.objectContaining({
          senderThreadId: impl.id,
          body: expect.stringContaining("created your Child"),
          status: "delivered",
        }),
      );
      // The notice started no turn: only the user's followed the mark.
      expect(lead.recentTurns.findIndex((turn: { id: string }) => turn.id === mark)).toBe(1);
    },
    SCENARIO_TIMEOUT,
  );
});
