/**
 * The Real-harness contract suite for OpenCode (ADR-0022): the real CLI, daemon, Rex, and
 * `opencode`, in a trusted temp project under `~/Dev`. Opt-in: `vp run test:live` (see
 * `liveFixture.ts`).
 *
 * The model is `$REGENT_LIVE_OPENCODE_MODEL`, `provider/model`, or with none set, the default in
 * the user's OpenCode config (#245). OpenCode runs on the user's own config and sign-ins, so each
 * case's sessions stay in their OpenCode data, under the temp folder's path.
 *
 * A probe Thread runs one turn first. When its turn fails because no model can run (no sign-in,
 * an expired one, or a spent free or paid limit), every case is skipped, naming why.
 *
 * - A headless Thread runs turns on Messages, sends the human a Message with `regent_send`, and is
 *   steered and interrupted.
 * - A Thread creates an OpenCode child, whose Reply wakes it.
 * - Attach opens `opencode --server` on the Thread's running server, a Message's turn shows in
 *   the TUI, and a prompt typed there is the user's. Detach leaves the server running, and the
 *   next Message runs headless on it.
 *
 * Settling on OpenCode's record is `openCodeDeliveryEvidence.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Drives real processes and a real Rex session.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findOnPath } from "../src/doctor/probe.ts";
import { mergePathEntries } from "../src/env.ts";
import {
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  rex,
  SCENARIO_TIMEOUT,
  typeInto,
} from "./liveFixture.ts";

const MODEL = process.env["REGENT_LIVE_OPENCODE_MODEL"];
const INSTALLED =
  findOnPath("opencode", {
    PATH: mergePathEntries(
      process.env["PATH"],
      NodePath.join(NodeOS.homedir(), ".opencode", "bin"),
    ),
  }) !== undefined;

/** The failure classes that mean no model can run here, rather than a fault in regent. */
const NO_MODEL = ["credentials", "usage-limit", "billing"];

const sleepTurn = (seconds: number) =>
  `Run the shell command \`sleep ${seconds}\` with your bash tool, then reply with just: slept`;

const screen = (block: string) => rex("capture", "-s", block, "-b", block, "--trim");

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!LIVE || !INSTALLED)("OpenCode, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("opencode");
    live.project("oc", { harness: "opencode", ...(MODEL === undefined ? {} : { model: MODEL }) });
    // Shell and edits run in the workspace without asking; leaving it asks.
    live.appendProject("oc", 'permission_mode = "auto"\n');
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  /**
   * Why no model can run, from a probe Thread's first turn, or undefined when one can. Run once,
   * by the first case: `expect.poll` runs only inside a test.
   */
  let probe: Promise<string | undefined> | undefined;
  const unavailable = () =>
    (probe ??= (async () => {
      await live.regent("create", "--project", "oc", "--name", "probe", "Reply with just: ready");
      const turn = await live.turnEnded("oc:probe", undefined);
      return turn.status === "failed" && NO_MODEL.includes(turn.failure?.class)
        ? `${turn.failure.class}: ${turn.failure.label}`
        : undefined;
    })());
  const needsModel = async (skip: (condition: boolean, note?: string) => void) => {
    const why = await unavailable();
    skip(why !== undefined, `No OpenCode model can run here (${why})`);
  };

  it(
    "runs headless turns, messages the human, and is steered and interrupted",
    async (ctx) => {
      await needsModel(ctx.skip);
      const created = await live.regent(
        "create",
        "--project",
        "oc",
        "--name",
        "solo",
        "Use your regent_send tool once to send the human the text: ping. Then reply with just: sent",
      );
      const ref = `oc:${created.thread.name}`;
      expect(await live.turnEnded(ref, undefined)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      const thread = await live.show(ref);
      // With no model named, the one the server ran.
      expect(thread.model).toMatch(MODEL === undefined ? /^[^/]+\/.+/ : new RegExp(`^${MODEL}`));
      const inbox = await live.regent("inbox");
      expect(inbox.items, JSON.stringify(inbox)).toContainEqual(
        expect.objectContaining({
          kind: "message",
          message: expect.objectContaining({ from: ref, body: expect.stringContaining("ping") }),
        }),
      );

      await live.steerAndInterrupt(ref, sleepTurn);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "creates an OpenCode child, whose Reply wakes it",
    async (ctx) => {
      await needsModel(ctx.skip);
      const lead = await live.regent(
        "create",
        "--project",
        "oc",
        "--name",
        "lead",
        'Call your regent_create tool exactly once, with task "Reply with just: hello from the child". Then reply with just: created',
      );
      const childOf = async () =>
        (await live.regent("list", "--project", "oc")).threads.find(
          // `any`: a Thread as `regent list --json` prints it, read field by field.
          (thread: any) => thread.parent === lead.thread.id,
        );
      await expect.poll(childOf, POLL).toBeDefined();
      const child = await childOf();
      expect(child).toMatchObject({ harness: "opencode", creator: lead.thread.id });

      // Its Reply wakes the parent.
      await expect
        .poll(async () => (await live.show("oc:lead")).recentMessages, POLL)
        .toContainEqual(
          expect.objectContaining({
            senderThreadId: child.id,
            body: expect.stringContaining("hello from the child"),
            status: "delivered",
          }),
        );
      // Read as a steer into the parent's running turn, or as a turn of its own.
      expect(await live.turnEnded("oc:lead", undefined)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "attaches OpenCode's TUI to the running server, and detaches leaving it running",
    async (ctx) => {
      await needsModel(ctx.skip);
      await live.regent("create", "--project", "oc", "--name", "tui", "Reply with just: ready");
      const ref = "oc:tui";
      await live.turnEnded(ref, undefined);
      const before = await live.show(ref);
      const server = before.lease.pid as number;

      expect(await live.regent("attach", ref)).toMatchObject({ outcome: "attaching" });
      await expect.poll(async () => (await live.show(ref)).attach?.status, POLL).toBe("running");
      const attached = await live.show(ref);
      expect(attached).toMatchObject({
        mode: "attached",
        attach: { shared: true },
        lease: { holder: "headless", pid: server },
        session: { current: before.session.current },
      });
      const block: string = attached.attach.block;

      // A Message runs headless on the shared server, and its turn shows in the TUI.
      let mark = await live.mark(ref);
      expect(await live.regent("send", ref, "Reply with just: PONG-HEADLESS")).toMatchObject({
        outcome: "woke",
      });
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "regent",
      });
      await expect.poll(() => screen(block).includes("PONG-HEADLESS"), POLL).toBe(true);

      // A prompt typed in the TUI is the user's.
      mark = await live.mark(ref);
      typeInto(block, "Reply with just: TYPED-IN-TUI");
      expect(await live.turnEnded(ref, mark)).toMatchObject({
        status: "completed",
        origin: "human",
      });

      // Detach closes the TUI; the server keeps running, and its lease.
      await live.regent("detach", ref);
      await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
      expect(await live.show(ref)).toMatchObject({
        attach: null,
        lease: { holder: "headless", pid: server },
      });
      expect(alive(server)).toBe(true);

      // The next Message runs headless on the same server and session.
      mark = await live.mark(ref);
      await live.regent(
        "send",
        ref,
        "What did you reply to the first message? Reply with just that.",
      );
      expect(await live.turnEnded(ref, mark)).toMatchObject({ status: "completed" });
      expect(await live.show(ref)).toMatchObject({
        lease: { pid: server },
        session: { current: before.session.current },
      });
    },
    SCENARIO_TIMEOUT,
  );
});
