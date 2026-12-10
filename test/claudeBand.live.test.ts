/**
 * The Claude band (#491), live: the real CLI, daemon, Rex, Claude Code, and the installed regent
 * plugin, whose mod lists an attached Thread's children above its prompt. Opt-in: `vp run
 * test:live` (see `liveFixture.ts`). It needs `regent doctor` to pass, and a Claude Code that loads
 * plugin mods.
 *
 * An attached parent's band lists a child created under it, then a second one as it arrives. The
 * band's first row, pressed from the keyboard (Ctrl+X Tab focuses the band, Enter presses), attaches
 * that child as the parent: Rex's CLI sends keys, not clicks, and a click is the same press.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { bandRow } from "../plugins/regent/tests/bandRow.ts";
import {
  CLEANUP_TIMEOUT,
  CLAUDE_MODEL,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  rex,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

const CLAUDE = { harness: "claude", model: CLAUDE_MODEL } as const;

/** A Rex block's screen, as the user sees it. */
const screen = (block: string) => rex("capture", "-s", block, "-b", block, "--trim");

describe.skipIf(!LIVE)("The Claude band, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("band");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "lists an attached Thread's children as they arrive, and a press on a row attaches that child",
    async () => {
      live.project("band", CLAUDE);
      await live.regent("create", "--project", "band", "--name", "lead", "--attach");
      const block: string = (await live.attached("band:lead")).attach.block;
      const createChild = (name: string) =>
        live.regent(
          "create",
          "--project",
          "band",
          "--parent",
          "band:lead",
          "--name",
          name,
          "Reply with just: ok",
        );

      await createChild("scout");
      await expect.poll(() => screen(block), POLL).toMatch(bandRow("scout"));
      await createChild("second");
      await expect.poll(() => screen(block), POLL).toMatch(bandRow("second"));
      const rows = screen(block);
      expect(rows).toMatch(bandRow("scout"));
      expect(rows.search(bandRow("scout"))).toBeLessThan(rows.search(bandRow("second")));

      rex("send-key", "-s", block, "-b", block, "ctrl+x", "tab");
      rex("send-key", "-s", block, "-b", block, "enter");
      const scout = await live.attached("band:scout");
      expect(scout.attach.block).not.toBe(block);
      // The parent keeps its band, which marks scout attached (#500).
      await expect.poll(() => screen(block), POLL).toMatch(bandRow("scout", { attached: true }));
    },
    SCENARIO_TIMEOUT,
  );
});
