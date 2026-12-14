/**
 * The Supervisor's turn, delivery, and steer bookkeeping, one input at a time (#250). Each row is
 * an ordering of inputs, as the event pump and a steer or prompt call could interleave them, and
 * the outputs each input gives. A new ordering case is a row here, not a fake-driver flag.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Tracker from "../src/headless/processTracker.ts";

/** An output as a row reads it: the report's command and payload, or what to do. */
const show = (output: Tracker.Output) =>
  output.type === "report"
    ? { [output.operation.name]: output.commandId, payload: output.payload }
    : output.type;

const run = (source: Tracker.Source, inputs: ReadonlyArray<Tracker.Input>) => {
  let state = Tracker.initial({ generation: "g", source, now: 0 });
  const outputs: Array<ReadonlyArray<ReturnType<typeof show>>> = [];
  for (const input of inputs) {
    const result = Tracker.step(state, input);
    state = result.state;
    outputs.push(result.outputs.map(show));
  }
  return { state, outputs };
};

const turnStarted: Tracker.Input = { type: "turn-started" };
const turnEnded = (
  fields: { readonly promptRefs?: ReadonlyArray<string>; readonly now?: number } = {},
): Tracker.Input => ({
  type: "turn-ended",
  outcome: "completed",
  finalText: "done",
  now: fields.now ?? 0,
  ...(fields.promptRefs === undefined ? {} : { promptRefs: fields.promptRefs }),
});
const steerQueued = (ref: string, deliveryId: string): Tracker.Input => ({
  type: "steer-returned",
  deliveryId,
  disposition: "queued",
  ref,
  now: 0,
});
const promptWritten = (deliveryId: string, ref: string, now = 0): Tracker.Input => ({
  type: "prompt-written",
  deliveryId,
  disposition: "queued",
  ref,
  now,
});

const started = (turnId: string, payload: object) => ({
  "turn.started": `${turnId}:started`,
  payload: { turnId, ...payload },
});
const ended = (turnId: string) => ({
  "turn.ended": `${turnId}:ended`,
  payload: { turnId, outcome: "completed", finalText: "done" },
});
const result = (turnId: string, deliveryIds: ReadonlyArray<string>) => ({
  "turn.result": `${turnId}:result`,
  payload: { generation: "g", outcome: "completed", deliveryIds, finalText: "done" },
});

describe("the process tracker", () => {
  it.each([
    {
      ordering: "a steer echo before the steer call returns is read once the call returns",
      source: Tracker.DRIVER_TURNS,
      inputs: [
        turnStarted,
        { type: "steer-read", ref: "s1" },
        steerQueued("s1", "d1"),
        turnEnded(),
      ],
      outputs: [
        ["cancel-idle", started("g:1", {})],
        [],
        [{ "steer.read": "g:steer-read:s1", payload: { deliveryId: "d1" } }],
        ["turn-ended", "arm-idle", ended("g:1")],
      ],
    },
    {
      ordering: "a steer unread at turn end is late, and runs as the next prompt",
      source: Tracker.DRIVER_TURNS,
      inputs: [
        turnStarted,
        steerQueued("s1", "d1"),
        turnEnded(),
        // The harness now holds it as a prompt, so dropping it returns the delivery.
        { type: "input-dropped", ref: "s1" },
      ],
      outputs: [
        ["cancel-idle", started("g:1", {})],
        [],
        [
          "turn-ended",
          { "steer.late": "g:1:steer-late:s1", payload: { deliveryId: "d1" } },
          "arm-idle",
          ended("g:1"),
        ],
        [{ "input.dropped": "g:dropped:s1", payload: { deliveryId: "d1" } }],
      ],
    },
    {
      ordering: "a steer the ending turn consumed was read",
      source: Tracker.HOOK_TURNS,
      inputs: [turnStarted, steerQueued("s1", "d1"), turnEnded({ promptRefs: ["s1"] })],
      outputs: [
        ["cancel-idle"],
        [],
        [
          "turn-ended",
          { "steer.read": "g:steer-read:s1", payload: { deliveryId: "d1" } },
          "arm-idle",
          result("g:1", []),
        ],
      ],
    },
    {
      ordering: "a steer dropped before the steer call returns is dropped once the call returns",
      source: Tracker.DRIVER_TURNS,
      inputs: [turnStarted, { type: "input-dropped", ref: "s1" }, steerQueued("s1", "d1")],
      outputs: [
        ["cancel-idle", started("g:1", {})],
        [],
        [{ "input.dropped": "g:dropped:s1", payload: { deliveryId: "d1" } }],
      ],
    },
    {
      ordering: "a prompt dropped before the prompt call returns is dropped once the call returns",
      source: Tracker.DRIVER_TURNS,
      inputs: [
        turnStarted,
        { type: "prompt-writing", deliveryId: "d1" },
        { type: "input-dropped", ref: "p1" },
        promptWritten("d1", "p1"),
        turnEnded(),
      ],
      outputs: [
        ["cancel-idle", started("g:1", {})],
        ["cancel-idle"],
        [],
        [{ "input.dropped": "g:dropped:p1", payload: { deliveryId: "d1" } }],
        ["turn-ended", "arm-idle", ended("g:1")],
      ],
    },
    {
      ordering: "a steer dropped after the steer call returns is dropped, and not late",
      source: Tracker.DRIVER_TURNS,
      inputs: [
        turnStarted,
        steerQueued("s1", "d1"),
        { type: "input-dropped", ref: "s1" },
        turnEnded(),
      ],
      outputs: [
        ["cancel-idle", started("g:1", {})],
        [],
        [{ "input.dropped": "g:dropped:s1", payload: { deliveryId: "d1" } }],
        ["turn-ended", "arm-idle", ended("g:1")],
      ],
    },
    {
      ordering: "a turn that starts after the prompt call returns carries its delivery",
      source: Tracker.DRIVER_TURNS,
      inputs: [
        { type: "prompt-writing", deliveryId: "d1" },
        promptWritten("d1", "p1"),
        turnStarted,
        turnEnded({ promptRefs: ["p1"] }),
      ],
      outputs: [
        ["cancel-idle"],
        [],
        ["cancel-idle", started("g:1", { deliveryId: "d1" })],
        ["turn-ended", "arm-idle", ended("g:1")],
      ],
    },
    {
      ordering: "a turn that starts before the prompt call returns carries its delivery",
      source: Tracker.HOOK_TURNS,
      inputs: [
        { type: "prompt-writing", deliveryId: "d1" },
        turnStarted,
        promptWritten("d1", "p1"),
        turnEnded({ promptRefs: ["p1"] }),
      ],
      outputs: [
        ["cancel-idle"],
        ["cancel-idle"],
        [],
        ["turn-ended", "arm-idle", result("g:1", ["d1"])],
      ],
    },
    {
      ordering: "a turn the user typed in a shared TUI says so only when no delivery started it",
      source: Tracker.DRIVER_TURNS,
      inputs: [{ type: "turn-started", byHuman: true }],
      outputs: [["cancel-idle", started("g:1", { byHuman: true })]],
    },
    {
      ordering: "a turn that ends while a prompt waits stays warm for it",
      source: Tracker.HOOK_TURNS,
      inputs: [
        turnStarted,
        { type: "prompt-writing", deliveryId: "d2" },
        promptWritten("d2", "p2"),
        turnEnded(),
      ],
      outputs: [["cancel-idle"], ["cancel-idle"], [], ["turn-ended", result("g:1", [])]],
    },
    {
      ordering: "a prompt the harness handled without a turn lets the process idle",
      source: Tracker.DRIVER_TURNS,
      inputs: [
        { type: "prompt-writing", deliveryId: "d1" },
        {
          type: "prompt-written",
          deliveryId: "d1",
          disposition: "handled",
          ref: undefined,
          now: 0,
        },
      ],
      outputs: [["cancel-idle"], ["arm-idle"]],
    },
    {
      ordering: "a steer that found the turn ended starts its own turn",
      source: Tracker.DRIVER_TURNS,
      inputs: [
        { type: "steer-returned", deliveryId: "d1", disposition: "started", ref: "s1", now: 0 },
        turnStarted,
      ],
      outputs: [["cancel-idle"], ["cancel-idle", started("g:1", { deliveryId: "d1" })]],
    },
  ] satisfies ReadonlyArray<{
    ordering: string;
    source: Tracker.Source;
    inputs: ReadonlyArray<Tracker.Input>;
    outputs: ReadonlyArray<ReadonlyArray<unknown>>;
  }>)("$ordering", ({ source, inputs, outputs }) => {
    expect(run(source, inputs).outputs).toEqual(outputs);
  });

  it("tells an interrupt that the turn it aimed at ended by itself first", () => {
    const completed = run(Tracker.DRIVER_TURNS, [turnStarted, turnEnded()]).state;
    expect(Tracker.endedBeforeInterrupt(completed, "g:1")).toBe(true);
    const interrupted = run(Tracker.DRIVER_TURNS, [
      turnStarted,
      { type: "turn-ended", outcome: "interrupted", finalText: undefined, now: 0 },
    ]).state;
    expect(Tracker.endedBeforeInterrupt(interrupted, "g:1")).toBe(false);
    const running = run(Tracker.DRIVER_TURNS, [turnStarted]).state;
    expect(Tracker.endedBeforeInterrupt(running, "g:1")).toBe(false);
    // A turn the hooks opened first has no id here yet: the interrupt aims at the next one.
    const hookOpened = run(Tracker.HOOK_TURNS, []).state;
    expect(Tracker.nextTurnId(hookOpened)).toBe("g:1");
    const thenEnded = run(Tracker.HOOK_TURNS, [turnStarted, turnEnded()]).state;
    expect(Tracker.endedBeforeInterrupt(thenEnded, Tracker.nextTurnId(hookOpened))).toBe(true);
  });

  it("ignores a second turn start and an end with no turn open", () => {
    const { outputs, state } = run(Tracker.DRIVER_TURNS, [turnEnded(), turnStarted, turnStarted]);
    expect(outputs).toEqual([[], ["cancel-idle", started("g:1", {})], []]);
    expect(Tracker.nextTurnId(state)).toBe("g:2");
  });

  it("does not change the state it steps from", () => {
    const before = run(Tracker.DRIVER_TURNS, [turnStarted, steerQueued("s1", "d1")]).state;
    Tracker.step(before, turnEnded());
    expect(before.openTurnId).toBe("g:1");
    expect([...before.pendingSteers]).toEqual([["s1", "d1"]]);
  });

  describe("what both turn sources do at a turn's end (#268)", () => {
    const BOTH_SOURCES = [
      ["a driver", Tracker.DRIVER_TURNS],
      ["a hook-ledger", Tracker.HOOK_TURNS],
    ] as const;

    it.each(BOTH_SOURCES)("%s turn's end counts as activity", (_, source) => {
      expect(run(source, [turnStarted, turnEnded({ now: 5_000 })]).state.lastActiveAt).toBe(5_000);
    });

    it.each(BOTH_SOURCES)("%s turn's end forgets the prompts it consumed", (_, source) => {
      const inputs = [
        { type: "prompt-writing", deliveryId: "d1" } as const,
        promptWritten("d1", "p1"),
        turnStarted,
        turnEnded({ promptRefs: ["p1"] }),
      ];
      expect([...run(source, inputs).state.promptDeliveries]).toEqual([]);
    });
  });

  describe("what differs between the turn sources", () => {
    it("only a driver turn's end clears a prompt the harness already accepted", () => {
      const inputs = [
        turnStarted,
        { type: "prompt-writing", deliveryId: "d2" } as const,
        promptWritten("d2", "p2"),
        turnEnded(),
      ];
      const driver = run(Tracker.DRIVER_TURNS, inputs);
      expect(driver.outputs[3]).toEqual(["turn-ended", "arm-idle", ended("g:1")]);
      expect(Tracker.isQuiet(driver.state)).toBe(true);
      const hooks = run(Tracker.HOOK_TURNS, inputs);
      expect(hooks.outputs[3]).toEqual(["turn-ended", result("g:1", [])]);
      expect(hooks.state.pendingDeliveryId).toBe("d2");
    });
  });
});
