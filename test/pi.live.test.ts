/**
 * The Real-Harness contract suite for pi (#16; Attach #9): the real CLI, Daemon, Rex, pi, and
 * regent's pi extension, on Ben's default pi model, in a trusted temp Project under `~/Dev`.
 * Opt-in: `pnpm test:live` (see `liveFixture.ts`).
 *
 * One Thread, born Headless (pi has no hidden-TUI birth), makes the round trip: Headless turns,
 * steered and interrupted → Attach → a Message Wakes the idle TUI → Ben types a turn, which is
 * then steered and interrupted → `/quit` Detaches → a Headless turn on the same session file,
 * which stays linear (the handoff spike's `pichain` check).
 *
 * Hook events on the socket: Attached, the extension is the Turn ledger, so the turns `show`
 * records are its reports. Headless, the Driver keeps the ledger from RPC and the extension
 * only links the agent's tools to the Daemon, so the check is a `regent_send` the agent makes
 * to Ben, which arrives over the socket.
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
  POLL,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

// The turn may end before the sleep does, steered or not (#65): a pi `exec` tool that yields
// (Ben's Codex-conversion package sets `yield_time_ms`) leaves the command running in a shell
// session, and the model ends its turn to wait for the completion report, which Wakes the
// session later. The steps below check regent's outcomes, which hold either way.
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
        "Use your regent_send tool once to send ben the text: ping. Then reply with just: sent",
      );
      const ref = `roundtrip/${created.name}`;
      expect(await live.turnEnded(ref, undefined)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      const session: string = (await live.show(ref)).session.current;
      // Headless, the extension reached the socket: Ben got the Message from this Thread.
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

      // Ben types a turn; the extension reports it.
      mark = await live.mark(ref);
      typeInto(block, "Reply with just: typed");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "ben",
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
});
