/**
 * What resumes a Thread after a verdict (#697, spec #691). A resolution starts from one of four
 * plans: a process's exit, crash recovery, a detach, or the check of an attached TUI that stays.
 * Each verdict, and a detach with nothing to resolve, asks `decide`, then `afterVerdict` carries
 * out its answer. The continuation planners keep their own gates (`./continuations.ts`): the
 * crash-loop cap, a blocked approval, a hold for the user, and the Wake budget. When one plans
 * nothing, the answer's `otherwise` goes instead.
 *
 * Prior art: t3code's `restartContinuationRun` (`O2/RestartContinuation.ts`), a pure function over
 * the projection that continues a run only while its turn is the latest and still running.
 */
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import * as Phase from "../attach/phase.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import { isLive } from "../threads/row.ts";
import type { Continuations } from "./continuations.ts";
import type * as Decisions from "./decisions.ts";
import type { ResumeCause, SettlePlan } from "./decisions.ts";
import { type DeliverReport, deliverable, type Inbox } from "./inbox.ts";

/** What the verdict did. A detach with nothing to resolve, or a plan with nothing sent, did nothing. */
export interface Verdict {
  /** The Messages the verdict put back in the inbox. */
  readonly requeued: ReadonlySet<string>;
  /** The turn a `read` verdict recorded: started at its send, cut at the verdict (#635, #693). */
  readonly cutTurnId: string | undefined;
}

export const NOTHING_RESOLVED: Verdict = { requeued: new Set(), cutTurnId: undefined };

/**
 * The Thread's standing, loaded after the verdict's events are staged. Whether the user stopped
 * it is the detach plan's `humanStopped`, recorded at the cut.
 */
export interface Standing {
  /** It exists and is not archived. */
  readonly live: boolean;
  /** An attach holds the Thread now. */
  readonly attached: boolean;
  /** The TUI of an `attached` plan's attach still holds what it took from headless (#560). */
  readonly tuiHolds: boolean;
  readonly turnOpen: boolean;
  /** The Messages in its inbox a delivery could pick. */
  readonly waiting: ReadonlySet<string>;
}

interface RuleEntry {
  readonly why: string;
  /** The tickets the rule came from, the one that made it first. */
  readonly tickets: ReadonlyArray<string>;
}

/** Each rule an answer follows, and why. */
export const RESUME_RULES = {
  "attached-again": {
    why: "A detach's verdict found the Thread attached again: the new attach's TUI has the session, and its own detach resumes it.",
    tickets: ["#414"],
  },
  gone: {
    why: "The Thread is archived: the archive ended its Requests and Messages, so nothing resumes it. A detach's verdict finds one a failed workspace archived while its TUI was open.",
    tickets: ["#651"],
  },
  "human-stopped": {
    why: "The user stopped the turn the detach cut, or before a crash closed the TUI: their stop holds the inbox until they speak to the Thread.",
    tickets: ["#1", "#13"],
  },
  "attach-ended": {
    why: "The TUI that stays was detached or replaced before its verdict: that detach, or the new attach, resumes the Thread.",
    tickets: ["#560"],
  },
  "tui-delivers": {
    why: "The TUI stays: what waits goes through its adapter, unless a turn has started since.",
    tickets: ["#560"],
  },
  "turn-opened-since": {
    why: "A turn opened since the cut takes the cut turn's place. Only a late verdict finds one, as the exit, recovery and detach cut theirs first. Nothing is continued, nothing counts against the crash-loop cap, and what waits goes at that turn's end.",
    tickets: ["#693", "#635"],
  },
  "read-turn": {
    why: "A read verdict recorded the turn the gone process ran for the delivery: that turn is the one cut, and is continued in place of the plan's.",
    tickets: ["#635", "#693"],
  },
  "exit-cut-turn": {
    why: "A lost process cut a turn: it is continued, under the crash-loop cap. What the verdict put back stays waiting unless other Messages arrived, so a harness that dies on every prompt cannot loop, and a continuation it put back stops no other.",
    tickets: ["#13", "#413", "#289"],
  },
  "regent-stopped": {
    why: "Regent stopped the process itself, so nothing is continued: what waits goes.",
    tickets: ["#413"],
  },
  "exit-delivers": {
    why: "An exit with nothing to continue: what waits goes, and what the verdict put back stays waiting unless other Messages arrived.",
    tickets: ["#413", "#289"],
  },
  recovery: {
    why: "Recovery continues the turn the crash cut, or resends what was on its way when the process went, with what the verdict put back. A planned stop's is free.",
    tickets: ["#13", "#413"],
  },
  "detach-cut-turn": {
    why: "The detach cut a turn: it is continued headless. What the detach and its verdict put back does not count as a continuation waiting.",
    tickets: ["#9", "#414", "#289"],
  },
  "handoff-turn": {
    why: "The attach cut a turn to hand the session over, and the TUI closed or never started before continuing it: it is continued headless.",
    tickets: ["#9"],
  },
  serving: {
    why: "The user left the Thread idle mid-Request: one continuation to finish it, ahead of what waits, or past the crash-loop cap, a stop.",
    tickets: ["#44"],
  },
  "detached-delivers": {
    why: "A detach with nothing to continue: what waits goes headless, past a delivery the TUI never took.",
    tickets: ["#414"],
  },
} as const satisfies Record<string, RuleEntry>;

export type ResumeRule = keyof typeof RESUME_RULES;

/**
 * What resumes the Thread. `continue`: the continuation planner continues the cut turn.
 * `continue-after-loss`: the planner that resumes after a lost process continues the cut turn, or
 * resends what was on its way, under the crash-loop cap. `serving`: the continuation for a Request
 * left unfinished. `otherwise` goes when the planner plans nothing.
 */
export type Resume =
  | { readonly next: "nothing"; readonly rule: ResumeRule }
  | { readonly next: "hold"; readonly rule: ResumeRule }
  | {
      readonly next: "continue";
      readonly rule: ResumeRule;
      readonly turnId: string;
      readonly why: string;
      /** Messages put back that do not count as a continuation waiting (#289). */
      readonly holdBack: ReadonlySet<string>;
      readonly otherwise: Resume;
    }
  | {
      readonly next: "continue-after-loss";
      readonly rule: ResumeRule;
      readonly cause: ResumeCause;
      readonly turnId: string | undefined;
      readonly why: string;
      readonly holdBack?: ReadonlySet<string>;
      readonly resend?: ReadonlySet<string>;
      readonly otherwise?: Resume;
    }
  | { readonly next: "serving"; readonly rule: ResumeRule; readonly otherwise: Resume }
  | { readonly next: "deliver"; readonly rule: ResumeRule; readonly report: DeliverReport };

const nothing = (rule: ResumeRule): Resume => ({ next: "nothing", rule });
const deliver = (rule: ResumeRule, report: DeliverReport): Resume => ({
  next: "deliver",
  rule,
  report,
});

const TUI_CLOSED =
  "The TUI the human had open on this session closed while you were working, so Regent resumed you headless.";
const HANDED_OFF =
  "Regent stopped your turn to hand this session to the human's TUI, which closed before your turn could continue in it, so Regent resumed you headless.";
const NEVER_STARTED =
  "Regent stopped your turn to open this session in the human's TUI, but the TUI never started, so Regent resumed you headless.";

/** What resumes the Thread after `verdict` on `plan`'s resolution, given its standing. */
export const decide = (plan: SettlePlan, verdict: Verdict, standing: Standing): Resume => {
  if (plan.after === "detach" && standing.attached) return nothing("attached-again");
  if (!standing.live) return nothing("gone");
  const cutTurnId = verdict.cutTurnId ?? ("turnId" in plan ? plan.turnId : undefined);
  const cutRule = (own: ResumeRule): ResumeRule =>
    verdict.cutTurnId === undefined ? own : "read-turn";
  switch (plan.after) {
    case "attached":
      return standing.tuiHolds
        ? deliver("tui-delivers", { cause: "delivery-settled" })
        : nothing("attach-ended");
    case "recovery":
      if (standing.turnOpen) return deliver("turn-opened-since", { cause: "resumed-after-loss" });
      return {
        next: "continue-after-loss",
        rule: cutRule("recovery"),
        cause: plan.planned ? "daemon-stop" : "daemon-crash",
        turnId: cutTurnId,
        why: plan.why,
        resend: new Set([...plan.resend, ...verdict.requeued]),
      };
    case "exit": {
      const arrived = [...standing.waiting].some((id) => !verdict.requeued.has(id));
      const report: DeliverReport = {
        cause: "process-exited",
        ...(arrived ? {} : { holdBack: verdict.requeued }),
      };
      if (standing.turnOpen) return deliver("turn-opened-since", report);
      if (plan.stoppedBy !== undefined) return deliver("regent-stopped", report);
      if (cutTurnId === undefined) return deliver("exit-delivers", report);
      return {
        next: "continue-after-loss",
        rule: cutRule("exit-cut-turn"),
        cause: "process-exit",
        turnId: cutTurnId,
        why: plan.why,
        ...("holdBack" in report ? { holdBack: report.holdBack } : {}),
        otherwise: deliver("exit-delivers", report),
      };
    }
    case "detach": {
      if (plan.humanStopped) return { next: "hold", rule: "human-stopped" };
      if (standing.turnOpen) return deliver("turn-opened-since", { cause: "detached" });
      const holdBack = new Set([...plan.putBack, ...verdict.requeued]);
      const detached = deliver("detached-delivers", { cause: "detached" });
      if (cutTurnId !== undefined) {
        return {
          next: "continue",
          rule: cutRule("detach-cut-turn"),
          turnId: cutTurnId,
          why: TUI_CLOSED,
          holdBack,
          otherwise: detached,
        };
      }
      const serving: Resume = { next: "serving", rule: "serving", otherwise: detached };
      if (plan.handoffTurnId === undefined) return serving;
      return {
        next: "continue",
        rule: "handoff-turn",
        turnId: plan.handoffTurnId,
        why: plan.ran ? HANDED_OFF : NEVER_STARTED,
        holdBack,
        otherwise: serving,
      };
    }
  }
};

interface ResumeKit {
  readonly decisions: Decisions.Decisions;
  readonly inbox: Inbox;
  readonly continuations: Continuations;
  readonly phases: Phase.AttachPhases;
}

/** How the Thread was left, for a detach's result. */
type Outcome = "continued" | "held" | "idle";

interface Resumed {
  readonly answer: Resume;
  readonly events: ReadonlyArray<NewEvent>;
  readonly effects: ReadonlyArray<NewEffect>;
  readonly outcome: Outcome;
}

/**
 * Loads the Thread's standing, asks `decide`, and plans its answer. Its caller stages the events
 * after the verdict's own.
 */
export const afterVerdict = Effect.fn("resume.afterVerdict")(function* (
  kit: ResumeKit,
  commandId: string,
  threadId: string,
  now: number,
  plan: SettlePlan,
  verdict: Verdict,
) {
  const { readModel } = kit.decisions;
  const own =
    plan.after === "attached"
      ? yield* kit.phases.snapshotById(threadId, plan.generation)
      : undefined;
  const standing: Standing = {
    live: isLive(yield* kit.decisions.threadById(threadId)),
    attached: (yield* kit.phases.snapshot(threadId)) !== undefined,
    tuiHolds: own !== undefined && Phase.takenFromHeadless(own),
    turnOpen: (yield* readModel.openTurn(threadId)) !== undefined,
    waiting: new Set(
      (yield* readModel.inbox(threadId)).filter(deliverable).map((row) => row.message_id),
    ),
  };
  const answer = decide(plan, verdict, standing);
  const planned = yield* carryOut(kit, commandId, threadId, now, answer);
  return { answer, ...planned } satisfies Resumed;
});

const NONE = { events: [], effects: [] };

const carryOut = Effect.fn("resume.carryOut")(function* (
  kit: ResumeKit,
  commandId: string,
  threadId: string,
  now: number,
  answer: Resume,
): Effect.fn.Return<Omit<Resumed, "answer">, SqlError> {
  const { inbox, continuations } = kit;
  switch (answer.next) {
    case "nothing":
      return { ...NONE, outcome: "idle" };
    case "hold":
      return { events: yield* inbox.hold(threadId), effects: [], outcome: "held" };
    case "continue": {
      const continued = yield* continuations.continuation(
        commandId,
        threadId,
        answer.turnId,
        answer.why,
        { holdBack: answer.holdBack },
      );
      if (continued === undefined) {
        return yield* carryOut(kit, commandId, threadId, now, answer.otherwise);
      }
      return { ...continued, outcome: "continued" };
    }
    case "continue-after-loss": {
      const { next: _, rule: __, otherwise, ...input } = answer;
      const resumed = yield* continuations.resumeAfterLoss(commandId, threadId, now, input);
      if (resumed.events.length > 0 || resumed.effects.length > 0) {
        return { ...resumed, outcome: "continued" };
      }
      if (otherwise === undefined) return { ...NONE, outcome: "idle" };
      return yield* carryOut(kit, commandId, threadId, now, otherwise);
    }
    case "serving": {
      const serving = yield* continuations.servingContinuation(commandId, threadId, now);
      if (serving === undefined) {
        return yield* carryOut(kit, commandId, threadId, now, answer.otherwise);
      }
      return { ...serving, outcome: serving.continued ? "continued" : "held" };
    }
    case "deliver": {
      const held = (yield* inbox.holdOf(threadId)) !== undefined;
      const next = yield* inbox.deliver(commandId, threadId, answer.report);
      return { events: next.events, effects: next.effects, outcome: held ? "held" : "idle" };
    }
  }
});
