/**
 * Whether a delivery is due (`src/headless/due.ts`, #627), a pure table. The socket-seam suites
 * (#628's tests among them) cover the reports that ask it.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  type Answer,
  decide,
  DUE_CAUSES,
  DUE_RULES,
  type DueCause,
  type DueRule,
  type Standing,
} from "../src/headless/due.ts";

const CAUSE_RULES: ReadonlyArray<readonly [DueCause, DueRule]> = [
  ["turn-ended", "idle"],
  ["interrupt-settled", "idle"],
  // #636 decides whether a second delivery under way holds these two.
  ["delivery-handled", "no-turn"],
  ["delivery-failed", "no-turn"],
  ["delivery-dropped", "idle"],
  ["delivery-settled", "idle"],
  ["wake-budget-reset", "idle"],
  ["account-resumed", "idle"],
  ["attach-started-live", "turn-holds-one-while-idle"],
  // #633: a TUI that takes one at a time waits behind a delivery under way.
  ["adapter-live", "one-while-idle"],
  ["attach-called-off", "behind-turn"],
  // #634: a Thread on hold is never replaced, so no exception reads before the replacement.
  ["session-lost", "behind-turn"],
  // #635 decides whether an open turn holds these three.
  ["process-exited", "behind-turn"],
  ["resumed-after-loss", "regardless"],
  ["detached", "regardless"],
];

const IDLE: Standing = {
  live: true,
  onHold: false,
  unsettled: false,
  hold: undefined,
  attachOpening: false,
  turnOpen: false,
  underWay: false,
  oneWhileIdle: false,
};

const DELIVER: Answer = { deliver: true };
const wait = (why: Extract<Answer, { deliver: false }>["why"]): Answer => ({ deliver: false, why });

/** A Claude TUI: it takes one delivery at a time, and only while idle. */
const CLAUDE = { oneWhileIdle: true } as const;

const ANSWERS: ReadonlyArray<{
  readonly rule: DueRule;
  readonly standing: Partial<Standing>;
  readonly answer: Answer;
  readonly ticket: string;
  readonly what: string;
}> = [
  { rule: "idle", standing: {}, answer: DELIVER, ticket: "#4", what: "an idle Thread wakes" },
  {
    rule: "idle",
    standing: { turnOpen: true },
    answer: wait("turn-open"),
    ticket: "#4",
    what: "a running turn's end delivers",
  },
  {
    rule: "idle",
    standing: { underWay: true },
    answer: wait("under-way"),
    ticket: "#4",
    what: "a delivery under way delivers what waits when it ends",
  },
  {
    rule: "idle",
    standing: { turnOpen: true, ...CLAUDE },
    answer: wait("turn-open"),
    ticket: "#560",
    what: "a settle in a TUI that stays waits for a turn started since",
  },
  {
    rule: "no-turn",
    standing: { underWay: true },
    answer: DELIVER,
    ticket: "#283",
    what: "a handled or failed delivery goes past a second under way (#636 decides it)",
  },
  {
    rule: "no-turn",
    standing: { turnOpen: true },
    answer: wait("turn-open"),
    ticket: "#4",
    what: "a handled or failed delivery leaves what waits for the turn's end",
  },
  {
    rule: "turn-holds-one-while-idle",
    standing: { turnOpen: true, ...CLAUDE },
    answer: wait("turn-open"),
    ticket: "#553",
    what: "a TUI that takes one at a time gets nothing from its go-live while its turn runs",
  },
  {
    rule: "turn-holds-one-while-idle",
    standing: { turnOpen: true },
    answer: DELIVER,
    ticket: "#284",
    what: "a TUI Regent steers gets a prompt its adapter queues behind the turn",
  },
  {
    rule: "turn-holds-one-while-idle",
    standing: { underWay: true },
    answer: wait("under-way"),
    ticket: "#553",
    what: "an attach's first go-live waits behind a delivery under way",
  },
  {
    rule: "turn-holds-one-while-idle",
    standing: { underWay: true, ...CLAUDE },
    answer: wait("under-way"),
    ticket: "#553",
    what: "a TUI that takes one at a time waits behind a delivery under way at its first go-live",
  },
  {
    rule: "one-while-idle",
    standing: { turnOpen: true, ...CLAUDE },
    answer: wait("turn-open"),
    ticket: "#553",
    what: "a reconnect of a TUI that takes one at a time waits for its turn's end",
  },
  {
    rule: "one-while-idle",
    standing: { underWay: true, ...CLAUDE },
    answer: wait("under-way"),
    ticket: "#633",
    what: "a reconnect after a restart waits for the check to settle what the TUI was handed",
  },
  {
    rule: "one-while-idle",
    standing: { turnOpen: true, underWay: true },
    answer: DELIVER,
    ticket: "#284",
    what: "a pi adapter's takeover goes past the steer still under way, behind the turn",
  },
  {
    rule: "behind-turn",
    standing: { turnOpen: true },
    answer: DELIVER,
    ticket: "#501",
    what: "an attach called off hands the Message to the turn still running headless",
  },
  {
    rule: "behind-turn",
    standing: { underWay: true },
    answer: wait("under-way"),
    ticket: "#413",
    what: "a scheduled delivery starts a new process itself",
  },
  {
    rule: "regardless",
    standing: { turnOpen: true, underWay: true },
    answer: DELIVER,
    ticket: "#413",
    what: "a delivery scheduled before the loss still reads as under way, and what waits goes",
  },
  {
    rule: "idle",
    standing: { live: false },
    answer: wait("gone"),
    ticket: "#4",
    what: "an archived Thread takes nothing",
  },
  {
    rule: "regardless",
    standing: { unsettled: true },
    answer: wait("unsettled"),
    ticket: "#413",
    what: "a gone process's deliveries' verdict delivers",
  },
  {
    rule: "regardless",
    standing: { onHold: true },
    answer: wait("on-hold"),
    ticket: "#14",
    what: "a Thread on hold waits for the user's Message",
  },
  {
    rule: "idle",
    standing: { turnOpen: true, onHold: true },
    answer: wait("turn-open"),
    ticket: "#14",
    what: "a Thread on hold with a turn open holds nothing yet: its turn's end asks again",
  },
  {
    rule: "idle",
    standing: { underWay: true, onHold: true },
    answer: wait("under-way"),
    ticket: "#14",
    what: "a Thread on hold with a delivery under way holds nothing yet",
  },
  {
    rule: "regardless",
    standing: { unsettled: true, onHold: true },
    answer: wait("unsettled"),
    ticket: "#413",
    what: "a Thread on hold with a gone process's deliveries unsettled waits for their verdict",
  },
  {
    rule: "regardless",
    standing: { hold: "human-stopped" },
    answer: wait("inbox-held"),
    ticket: "#117",
    what: "the user's stop holds the inbox until they speak to the Thread",
  },
  {
    rule: "regardless",
    standing: { hold: "directory-missing" },
    answer: wait("inbox-held"),
    ticket: "#242",
    what: "a missing directory holds the inbox",
  },
  {
    rule: "regardless",
    standing: { hold: "usage-limit" },
    answer: DELIVER,
    ticket: "#421",
    what: "a paused account delivers, and only the user's Messages pass its hold",
  },
  {
    rule: "regardless",
    standing: { attachOpening: true },
    answer: wait("attach-opening"),
    ticket: "#97",
    what: "an attach holds what waits for its TUI",
  },
];

/** A cause that follows `rule`, to ask the decision with. */
const causeOf = (rule: DueRule): DueCause =>
  (Object.keys(DUE_CAUSES) as ReadonlyArray<DueCause>).find(
    (cause) => DUE_CAUSES[cause].rule === rule,
  )!;

describe("whether a delivery is due", () => {
  it("names a rule for every cause, and every rule has a cause", () => {
    expect(CAUSE_RULES.map(([cause]) => cause).sort()).toEqual(Object.keys(DUE_CAUSES).sort());
    expect(new Set(CAUSE_RULES.map(([, rule]) => rule))).toEqual(new Set(Object.keys(DUE_RULES)));
  });

  it.each(CAUSE_RULES)("%s follows the rule %s", (cause, rule) => {
    expect(DUE_CAUSES[cause].rule).toBe(rule);
    expect(DUE_CAUSES[cause].why).not.toBe("");
    expect(DUE_CAUSES[cause].tickets.length).toBeGreaterThan(0);
  });

  it.each(ANSWERS)("$rule: $what ($ticket)", ({ rule, standing, answer }) => {
    expect(decide(causeOf(rule), { ...IDLE, ...standing })).toEqual(answer);
  });

  it("asks every rule of an open turn, and of a delivery under way", () => {
    for (const rule of Object.keys(DUE_RULES) as ReadonlyArray<DueRule>) {
      const cases = ANSWERS.filter((row) => row.rule === rule);
      expect(
        cases.some((row) => row.standing.turnOpen === true),
        `${rule}: open turn`,
      ).toBe(true);
      expect(
        cases.some((row) => row.standing.underWay === true),
        `${rule}: under way`,
      ).toBe(true);
    }
  });

  it("never delivers past a hold, whatever the cause", () => {
    for (const cause of Object.keys(DUE_CAUSES) as ReadonlyArray<DueCause>) {
      for (const standing of [
        { live: false },
        { unsettled: true },
        { onHold: true },
        { hold: "stopped" as const },
        { hold: "crash-loop" as const },
        { attachOpening: true },
      ]) {
        expect(decide(cause, { ...IDLE, ...standing }).deliver, cause).toBe(false);
      }
    }
  });
});
