/**
 * Whether a Thread can take what waits in its inbox now (#627). A caller stages what it decided,
 * then reports what changed for the Thread as a cause. The inbox loads the Thread's standing, the
 * open turn included, and `decide` answers deliver, or wait and why. The inbox then picks the
 * Messages, applies the Wake budget and schedules the delivery.
 *
 * Each cause has a rule, a reason and the tickets it came from, the first the one that made it.
 * A rule has two parts: what an open turn means, and what a delivery under way means. No cause
 * steers: a delivery of what waits is always a prompt, and steering belongs to a send's routing.
 *
 * A cause is the inbox's word, not the domain's. It is not a `DeliveryCause`
 * (`./deliveryTransitions.ts`), which says why a delivery moves between statuses.
 *
 * Prior art: the delivery transition table (#409) is the one table every command asks before it
 * moves a delivery; this is the one table every report asks before it delivers what waits.
 * t3code has no counterpart: its queued messages wait only for the running turn.
 */
import type { InboxHoldReason } from "./decisions.ts";

/**
 * A recorded hold on the inbox, or one derived and never recorded: a missing directory outside
 * any project (#242), or a paused account (#421).
 */
export type Hold = InboxHoldReason | "directory-missing" | "usage-limit";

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

/** The six rules the causes follow. */
export const DUE_RULES = {
  /** Only an idle Thread takes what waits: the turn's end, or the delivery's, delivers. */
  idle: { openTurn: "holds", underWay: "holds" },
  /** An open turn holds; a delivery under way does not. */
  "no-turn": { openTurn: "holds", underWay: "ignored" },
  /** An open turn holds only a TUI that takes one at a time; a delivery under way holds. */
  "tui-idle": { openTurn: "holds-one-while-idle", underWay: "holds" },
  /** Both hold only a TUI that takes one at a time. */
  "tui-idle-only": { openTurn: "holds-one-while-idle", underWay: "holds-one-while-idle" },
  /** A delivery under way holds; the open turn is not consulted. */
  "behind-turn": { openTurn: "ignored", underWay: "holds" },
  /** Neither holds. */
  regardless: { openTurn: "ignored", underWay: "ignored" },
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
  // Keeps today's rule, which ignores a second delivery under way: #636 decides it.
  "delivery-handled": {
    rule: "no-turn",
    why: "The harness consumed a prompt and starts no turn for it, so what waited behind it goes. The flag that ignored the delivery under way dates from before staging, when the inbox could not see the delivery its caller was finishing.",
    tickets: ["#4", "#283", "#636"],
  },
  // Keeps today's rule, which ignores a second delivery under way: #636 decides it.
  "delivery-failed": {
    rule: "no-turn",
    why: "A delivery's retries ran out before its send: Messages queued behind it get their own attempt. The flag that ignored the delivery under way dates from before staging.",
    tickets: ["#4", "#283", "#636"],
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
    rule: "tui-idle",
    why: "An attach started with its adapter already registered: its first go-live, so nothing is under way. A TUI that takes one at a time gets nothing while its turn runs; any other's adapter queues the prompt behind the turn.",
    tickets: ["#553"],
  },
  "adapter-live": {
    rule: "tui-idle-only",
    why: "An adapter registered on a running attach: the first go-live, a reconnect after a restart, or a takeover after a pi session switch, whose steer can still be under way. A TUI that takes one at a time gets nothing while its turn runs, nor past a delivery the restart's check has yet to settle.",
    tickets: ["#284", "#553", "#633"],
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
  // Keeps today's rule, which never reads the open turn: #635 decides it.
  "process-exited": {
    rule: "behind-turn",
    why: "A process exited with nothing to continue: the exit cut its turn. The caller chooses which Messages it put back stay waiting.",
    tickets: ["#413"],
  },
  // Keeps today's rule, which never reads the open turn: #635 decides it.
  "resumed-after-loss": {
    rule: "regardless",
    why: "A crash or exit cut deliveries on their way and no continuation is due: a delivery scheduled before the loss still reads as under way. The caller chooses which Messages it put back stay waiting.",
    tickets: ["#13", "#413"],
  },
  // Keeps today's rule, which never reads the open turn: #635 decides it.
  detached: {
    rule: "regardless",
    why: "The TUI is gone, so the detach cut its turn, and a delivery the TUI never took is still scheduled.",
    tickets: ["#414"],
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
 * Whether what waits goes now, for `cause`, given the Thread's standing. A paused account
 * delivers: only the user's Messages pass its hold, which the inbox's pick applies.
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
