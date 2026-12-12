/**
 * Whether a Thread can take what waits in its inbox now (#627). A caller stages what it decided,
 * then reports a cause; the inbox loads the Thread's standing after that stage, so it reads what
 * the caller staged. No cause steers: steering belongs to a send's routing. A cause is not a
 * `DeliveryCause` (`./deliveryTransitions.ts`), which says why a delivery moves between statuses.
 *
 * Prior art: the delivery transition table (#409). t3code has no counterpart: its queued messages
 * wait only for the running turn.
 */
import type { InboxHoldReason } from "./decisions.ts";

/**
 * A recorded hold on the inbox, or one derived and never recorded: a missing directory outside
 * any project (#242), a paused account (#421), or a pending harness swap (#851).
 */
export type Hold = InboxHoldReason | "directory-missing" | "usage-limit" | "swapping";

/** Whether a Message from `sender` goes out despite the hold: the user's get through a pause (#425). */
export const passesHold = (hold: Hold | undefined, sender: string): boolean =>
  hold === undefined || (hold === "usage-limit" && sender === "human");

/**
 * What an open turn, or a delivery under way, means to a cause. `holds`: it holds what waits,
 * and its end delivers. `holds-one-while-idle`: it holds only a TUI that takes one delivery at a
 * time, and only while idle (#553); any other receiver's adapter or process queues the prompt
 * behind the turn. `ignored`: it is not consulted.
 */
export type Consults = "holds" | "holds-one-while-idle" | "ignored";

interface Rule {
  readonly openTurn: Consults;
  readonly underWay: Consults;
}

export const DUE_RULES = {
  idle: { openTurn: "holds", underWay: "holds" },
  /**
   * What waits gets past a delivery under way, not past an open turn. A delivery scheduled before
   * a loss or a detach still reads as under way, and does not hold; a turn open since does.
   */
  "past-under-way": { openTurn: "holds", underWay: "ignored" },
  "turn-holds-one-while-idle": { openTurn: "holds-one-while-idle", underWay: "holds" },
  "one-while-idle": { openTurn: "holds-one-while-idle", underWay: "holds-one-while-idle" },
  /** The process that holds the turn queues the prompt behind it. */
  "behind-turn": { openTurn: "ignored", underWay: "holds" },
} as const satisfies Record<string, Rule>;

export type DueRule = keyof typeof DUE_RULES;

interface CauseEntry {
  readonly rule: DueRule;
  readonly why: string;
  /** The tickets the rule came from, the one that made it first. */
  readonly tickets: ReadonlyArray<string>;
}

/** Each cause, its rule, and why. */
export const DUE_CAUSES = {
  "turn-ended": {
    rule: "idle",
    why: "The turn ended, or its later check listed the deliveries it read: what waited behind it goes, unless another turn is still open.",
    tickets: ["#4"],
  },
  "interrupt-settled": {
    rule: "idle",
    why: "The turn stopped for an interrupt-mode Message, or ended first. The turn's end delivers the inbox; this delivers only if nothing else will.",
    tickets: ["#8"],
  },
  "delivery-handled": {
    rule: "idle",
    why: "The harness consumed a prompt and starts no turn for it, so what waited behind it goes, unless another delivery is still under way: its end delivers.",
    tickets: ["#4", "#636"],
  },
  "delivery-failed": {
    rule: "idle",
    why: "A delivery's retries ran out before its send: Messages queued behind it get their own attempt, unless another delivery is still under way: its end delivers.",
    tickets: ["#4", "#636"],
  },
  "delivery-dropped": {
    rule: "idle",
    why: "The harness or a TUI's adapter dropped a prompt unread: it goes again with what waits, at once if the Thread is idle.",
    tickets: ["#8"],
  },
  "delivery-settled": {
    rule: "idle",
    why: "A delivery a TUI that stays held, and no turn took, got its verdict: what waits goes through its adapter, unless a turn has started since.",
    tickets: ["#560"],
  },
  "wake-budget-reset": {
    rule: "idle",
    why: "The user reset the Wake budget by hand: what it held goes if the Thread is idle. Their stop still holds the inbox until they speak to the Thread.",
    tickets: ["#7", "#117"],
  },
  "account-resumed": {
    rule: "idle",
    why: "A paused account resumed and no continuation is due: a running turn, or a delivery under way, delivers what waited when it ends.",
    tickets: ["#421"],
  },
  "attach-started-live": {
    rule: "turn-holds-one-while-idle",
    why: "An attach started with its adapter already registered: its first go-live, so nothing is under way. A TUI that takes one at a time gets nothing while its turn runs; any other's adapter queues the prompt behind the turn.",
    tickets: ["#553"],
  },
  "adapter-live": {
    rule: "one-while-idle",
    why: "An adapter registered on a running attach: the first go-live, a reconnect after a restart, or a takeover after a pi session switch, whose steer can still be under way. A TUI that takes one at a time gets nothing while its turn runs, nor past a delivery the restart's check has yet to settle.",
    tickets: ["#284", "#553", "#633"],
  },
  "adapter-reconnected": {
    rule: "one-while-idle",
    why: "An adapter reconnected without a restart and said which delivery it last handed its TUI: what its dropped connection lost went back to the inbox first, to go again ahead of what waits. A TUI that takes one at a time gets nothing while its turn runs, nor past a delivery it was handed and no turn has taken yet.",
    tickets: ["#650"],
  },
  "attach-called-off": {
    rule: "behind-turn",
    why: "An attach was called off before its headless turn stopped: the Thread never left headless, and its process queues the prompt behind the turn that still runs.",
    tickets: ["#501"],
  },
  "session-lost": {
    rule: "behind-turn",
    why: "A start found the Thread's session lost, and the Thread moved on from it or it was replaced: no process holds a turn. A Thread on hold is never replaced.",
    tickets: ["#14", "#634"],
  },
  "process-exited": {
    rule: "idle",
    why: "A process exited with nothing to continue: the exit cut its turn. A turn open at a late settle's verdict is a new process's, started by a delivery the exit left scheduled: its end delivers. The caller chooses which Messages it put back stay waiting.",
    tickets: ["#413", "#635"],
  },
  "resumed-after-loss": {
    rule: "past-under-way",
    why: "A crash or exit cut deliveries on their way and no continuation is due: a delivery scheduled before the loss still reads as under way. A turn open at a late settle's verdict is a new process's: its end delivers. The caller chooses which Messages it put back stay waiting.",
    tickets: ["#13", "#413", "#635"],
  },
  "harness-swapped": {
    rule: "idle",
    why: "The Thread moved to another harness, or its swap was called off: what arrived meanwhile goes to the harness it is on now.",
    tickets: ["#851"],
  },
  detached: {
    rule: "past-under-way",
    why: "The TUI is gone, so the detach cut its turn, and a delivery the TUI never took is still scheduled. A turn open at a late settle's verdict is a new process's, started by that delivery: its end delivers.",
    tickets: ["#414", "#635"],
  },
} as const satisfies Record<string, CauseEntry>;

export type DueCause = keyof typeof DUE_CAUSES;

/** The causes that carry the Messages a command put back that stay waiting (`holdBack`). */
export type HoldsBackCause = "process-exited" | "resumed-after-loss";

/** A Thread's standing, as the inbox loads it after its caller staged. */
export interface Standing {
  /** It exists and is not archived. */
  readonly live: boolean;
  /** A lost session that may be live holds it until the user's Message (#14). */
  readonly onHold: boolean;
  /** A gone process's deliveries are not settled yet: their verdict delivers (#413). */
  readonly unsettled: boolean;
  readonly hold: Hold | undefined;
  /** An attach holds what waits for a TUI not live yet. */
  readonly attachOpening: boolean;
  readonly turnOpen: boolean;
  /** A delivery is scheduled or sent and not yet settled. */
  readonly underWay: boolean;
  /** Its session's TUI takes one delivery at a time, and only while idle (#553). */
  readonly oneWhileIdle: boolean;
}

export type Wait =
  | "turn-open"
  | "under-way"
  | "gone"
  | "unsettled"
  | "on-hold"
  | "inbox-held"
  | "attach-opening";

export type Answer = { readonly deliver: true } | { readonly deliver: false; readonly why: Wait };

const holds = (consults: Consults, oneWhileIdle: boolean) =>
  consults === "holds" || (consults === "holds-one-while-idle" && oneWhileIdle);

const waits = (why: Wait): Answer => ({ deliver: false, why });

/**
 * A paused account delivers: only the user's Messages pass its hold, which the inbox's pick
 * applies. Every wait plans nothing, so the order of the checks changes no plan; only a Thread on
 * hold returns what it holds, so its check stays after the turn and what is under way.
 */
export const decide = (cause: DueCause, standing: Standing): Answer => {
  const rule = DUE_RULES[DUE_CAUSES[cause].rule];
  if (standing.turnOpen && holds(rule.openTurn, standing.oneWhileIdle)) return waits("turn-open");
  if (standing.underWay && holds(rule.underWay, standing.oneWhileIdle)) return waits("under-way");
  if (!standing.live) return waits("gone");
  if (standing.unsettled) return waits("unsettled");
  if (standing.onHold) return waits("on-hold");
  if (standing.hold !== undefined && standing.hold !== "usage-limit") return waits("inbox-held");
  if (standing.attachOpening) return waits("attach-opening");
  return { deliver: true };
};
