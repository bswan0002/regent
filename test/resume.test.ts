/**
 * What resumes a Thread after a verdict (`src/headless/resume.ts`, #697), a pure table. The
 * settle, settled, recovery, detach and attach suites cover the commands that ask it, at the
 * socket; this pins the branches no socket test reaches (#704), such as a turn open at a detach's
 * verdict or at recovery (#693).
 */
import { describe, expect, it } from "@effect/vitest";
import type { SettlePlan } from "../src/headless/decisions.ts";
import {
  decide,
  NOTHING_RESOLVED,
  type Resume,
  RESUME_RULES,
  type ResumeRule,
  type Standing,
  type Verdict,
} from "../src/headless/resume.ts";

const EXIT = {
  after: "exit",
  turnId: "cut",
  why: "It exited.",
  detail: "exit 1",
} satisfies SettlePlan;
const RECOVERY = {
  after: "recovery",
  planned: false,
  turnId: "cut",
  why: "The daemon ended.",
  detail: "the previous daemon ended",
  resend: ["on-its-way"],
} satisfies SettlePlan;
const DETACH = {
  after: "detach",
  generation: "tui",
  turnId: "cut",
  ran: true,
  humanStopped: false,
  putBack: ["detach-put-back"],
  detail: "the TUI exited",
} satisfies SettlePlan;
const { turnId: _cut, ...DETACH_UNCUT } = DETACH;
const ATTACHED = {
  after: "attached",
  generation: "tui",
  deliveryIds: ["handed"],
  detail: "the restart's check",
} satisfies SettlePlan;

const PUT_BACK: Verdict = { requeued: new Set(["put-back"]), cutTurnId: undefined };
const READ: Verdict = { requeued: new Set(), cutTurnId: "read" };

const IDLE: Standing = {
  live: true,
  attached: false,
  tuiHolds: false,
  turnOpen: false,
  waiting: new Set(),
};

const TUI_CLOSED = expect.stringContaining("closed while you were working");
const exited = (rule: ResumeRule, holdBack?: ReadonlyArray<string>): Resume => ({
  next: "deliver",
  rule,
  report: {
    cause: "process-exited",
    ...(holdBack === undefined ? {} : { holdBack: new Set(holdBack) }),
  },
});
const detached: Resume = {
  next: "deliver",
  rule: "detached-delivers",
  report: { cause: "detached" },
};

const ROWS: ReadonlyArray<{
  readonly plan: SettlePlan;
  readonly verdict?: Verdict;
  readonly standing?: Partial<Standing>;
  readonly answer: Resume;
  readonly ticket: string;
  readonly what: string;
}> = [
  // After an exit.
  {
    plan: EXIT,
    answer: {
      next: "continue-after-loss",
      rule: "exit-cut-turn",
      cause: "process-exit",
      turnId: "cut",
      why: "It exited.",
      holdBack: new Set(),
      otherwise: exited("exit-delivers", []),
    },
    ticket: "#13",
    what: "an exit continues the turn it cut, under the crash-loop cap, or else delivers what waits",
  },
  {
    plan: EXIT,
    verdict: PUT_BACK,
    standing: { waiting: new Set(["put-back"]) },
    answer: {
      next: "continue-after-loss",
      rule: "exit-cut-turn",
      cause: "process-exit",
      turnId: "cut",
      why: "It exited.",
      holdBack: new Set(["put-back"]),
      otherwise: exited("exit-delivers", ["put-back"]),
    },
    ticket: "#289",
    what: "what the verdict put back stays waiting, and a continuation it put back stops no other",
  },
  {
    plan: EXIT,
    verdict: PUT_BACK,
    standing: { waiting: new Set(["put-back", "arrived"]) },
    answer: {
      next: "continue-after-loss",
      rule: "exit-cut-turn",
      cause: "process-exit",
      turnId: "cut",
      why: "It exited.",
      otherwise: exited("exit-delivers"),
    },
    ticket: "#413",
    what: "what the verdict put back goes with Messages that arrived, in arrival order",
  },
  {
    plan: EXIT,
    verdict: READ,
    answer: {
      next: "continue-after-loss",
      rule: "read-turn",
      cause: "process-exit",
      turnId: "read",
      why: "It exited.",
      holdBack: new Set(),
      otherwise: exited("exit-delivers", []),
    },
    ticket: "#635",
    what: "a read verdict's turn is the one continued",
  },
  {
    plan: EXIT,
    verdict: READ,
    standing: { turnOpen: true },
    answer: exited("turn-opened-since", []),
    ticket: "#693",
    what: "a turn opened since the exit takes the read turn's place: nothing is continued",
  },
  {
    plan: EXIT,
    verdict: PUT_BACK,
    standing: { turnOpen: true, waiting: new Set(["put-back"]) },
    answer: exited("turn-opened-since", ["put-back"]),
    ticket: "#635",
    what: "a turn opened since the exit holds what waits, and the put-back stays held back",
  },
  {
    plan: { ...EXIT, stoppedBy: "regent" },
    answer: exited("regent-stopped", []),
    ticket: "#413",
    what: "an exit regent caused continues nothing",
  },
  {
    plan: { after: "exit", why: "It exited.", detail: "exit 1" },
    answer: exited("exit-delivers", []),
    ticket: "#413",
    what: "an exit that cut no turn delivers what waits",
  },
  {
    plan: EXIT,
    standing: { live: false },
    answer: { next: "nothing", rule: "gone" },
    ticket: "#651",
    what: "an archived Thread resumes nothing",
  },
  // After recovery.
  {
    plan: RECOVERY,
    answer: {
      next: "continue-after-loss",
      rule: "recovery",
      cause: "daemon-crash",
      turnId: "cut",
      why: "The daemon ended.",
      resend: new Set(["on-its-way"]),
    },
    ticket: "#13",
    what: "a crash's recovery continues the turn it cut, or resends what was on its way",
  },
  {
    plan: { ...RECOVERY, planned: true },
    answer: {
      next: "continue-after-loss",
      rule: "recovery",
      cause: "daemon-stop",
      turnId: "cut",
      why: "The daemon ended.",
      resend: new Set(["on-its-way"]),
    },
    ticket: "#13",
    what: "a planned stop's recovery is free",
  },
  {
    plan: RECOVERY,
    verdict: PUT_BACK,
    answer: {
      next: "continue-after-loss",
      rule: "recovery",
      cause: "daemon-crash",
      turnId: "cut",
      why: "The daemon ended.",
      resend: new Set(["on-its-way", "put-back"]),
    },
    ticket: "#413",
    what: "what the verdict put back goes again with what recovery put back",
  },
  {
    plan: RECOVERY,
    verdict: READ,
    answer: {
      next: "continue-after-loss",
      rule: "read-turn",
      cause: "daemon-crash",
      turnId: "read",
      why: "The daemon ended.",
      resend: new Set(["on-its-way"]),
    },
    ticket: "#635",
    what: "a read verdict's turn is the one recovery continues",
  },
  {
    plan: { after: "recovery", planned: false, why: "The daemon ended.", detail: "d", resend: [] },
    answer: {
      next: "continue-after-loss",
      rule: "recovery",
      cause: "daemon-crash",
      turnId: undefined,
      why: "The daemon ended.",
      resend: new Set(),
    },
    ticket: "#13",
    what: "recovery with no cut turn resends what was on its way",
  },
  {
    plan: RECOVERY,
    verdict: READ,
    standing: { turnOpen: true },
    answer: {
      next: "deliver",
      rule: "turn-opened-since",
      report: { cause: "resumed-after-loss" },
    },
    ticket: "#693",
    what: "a turn opened since recovery takes the cut turn's place, and nothing counts against the cap",
  },
  // In a TUI that stays.
  {
    plan: ATTACHED,
    standing: { attached: true, tuiHolds: true },
    answer: { next: "deliver", rule: "tui-delivers", report: { cause: "delivery-settled" } },
    ticket: "#560",
    what: "the TUI stays: what waits goes through its adapter",
  },
  {
    plan: ATTACHED,
    standing: { attached: true },
    answer: { next: "nothing", rule: "attach-ended" },
    ticket: "#560",
    what: "the attach the check was for ended or was replaced",
  },
  // After a detach, in its own command (nothing resolved) and at its verdict.
  {
    plan: DETACH,
    answer: {
      next: "continue",
      rule: "detach-cut-turn",
      turnId: "cut",
      why: TUI_CLOSED,
      holdBack: new Set(["detach-put-back"]),
      otherwise: detached,
    },
    ticket: "#414",
    what: "a detach continues the turn it cut headless, or else delivers what waits",
  },
  {
    plan: DETACH,
    verdict: PUT_BACK,
    answer: {
      next: "continue",
      rule: "detach-cut-turn",
      turnId: "cut",
      why: TUI_CLOSED,
      holdBack: new Set(["detach-put-back", "put-back"]),
      otherwise: detached,
    },
    ticket: "#289",
    what: "a continuation the detach or its verdict put back stops no other",
  },
  {
    plan: DETACH,
    verdict: READ,
    answer: {
      next: "continue",
      rule: "read-turn",
      turnId: "read",
      why: TUI_CLOSED,
      holdBack: new Set(["detach-put-back"]),
      otherwise: detached,
    },
    ticket: "#635",
    what: "a read verdict's turn is the one a detach continues",
  },
  {
    plan: DETACH,
    verdict: READ,
    standing: { turnOpen: true },
    answer: { next: "deliver", rule: "turn-opened-since", report: { cause: "detached" } },
    ticket: "#693",
    what: "a turn opened since the detach takes the cut turn's place: no continuation, no serving one",
  },
  {
    plan: { ...DETACH, humanStopped: true },
    standing: { turnOpen: true },
    answer: { next: "hold", rule: "human-stopped" },
    ticket: "#13",
    what: "the user's stop holds the inbox",
  },
  {
    plan: DETACH,
    standing: { attached: true },
    answer: { next: "nothing", rule: "attached-again" },
    ticket: "#414",
    what: "a verdict that finds the Thread attached again leaves it to the new attach",
  },
  {
    plan: DETACH,
    standing: { attached: true, live: false },
    answer: { next: "nothing", rule: "attached-again" },
    ticket: "#414",
    what: "attached again reads before archived",
  },
  {
    plan: DETACH,
    standing: { live: false },
    answer: { next: "nothing", rule: "gone" },
    ticket: "#651",
    what: "a Thread archived while its TUI was open resumes nothing",
  },
  {
    plan: { ...DETACH_UNCUT, handoffTurnId: "handoff" },
    answer: {
      next: "continue",
      rule: "handoff-turn",
      turnId: "handoff",
      why: expect.stringContaining("hand this session to the human's TUI"),
      holdBack: new Set(["detach-put-back"]),
      otherwise: { next: "serving", rule: "serving", otherwise: detached },
    },
    ticket: "#9",
    what: "the turn the handoff cut is continued, or else the Request left unfinished",
  },
  {
    plan: { ...DETACH_UNCUT, handoffTurnId: "handoff", ran: false },
    answer: {
      next: "continue",
      rule: "handoff-turn",
      turnId: "handoff",
      why: expect.stringContaining("the TUI never started"),
      holdBack: new Set(["detach-put-back"]),
      otherwise: { next: "serving", rule: "serving", otherwise: detached },
    },
    ticket: "#9",
    what: "an attach whose TUI never started continues the turn its handoff cut",
  },
  {
    plan: DETACH_UNCUT,
    answer: { next: "serving", rule: "serving", otherwise: detached },
    ticket: "#44",
    what: "a Thread the user left idle mid-Request gets one to finish it, or else what waits goes",
  },
];

describe("what resumes a Thread after a verdict", () => {
  it.each(ROWS)("$plan.after ($ticket): $what", (row) => {
    const answer = decide(row.plan, row.verdict ?? NOTHING_RESOLVED, { ...IDLE, ...row.standing });
    expect(answer).toEqual(row.answer);
  });

  it("every rule is reached by a row and names its tickets", () => {
    const reached = new Set<ResumeRule>();
    const visit = (answer: Resume): void => {
      reached.add(answer.rule);
      if ("otherwise" in answer && answer.otherwise !== undefined) visit(answer.otherwise);
    };
    for (const row of ROWS) visit(row.answer);
    for (const [rule, entry] of Object.entries(RESUME_RULES)) {
      expect(reached, rule).toContain(rule);
      expect(entry.tickets.length, rule).toBeGreaterThan(0);
    }
  });
});
