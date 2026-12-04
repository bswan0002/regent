/**
 * The spec's sample fleet (`docs/research/tui-redesign.md`): 13 Threads in 2 projects, and the
 * attention items their `!` badges count. The fleet is invented; the TUI's frame tests draw it.
 */
import * as DateTime from "effect/DateTime";
import type { AttentionItemView } from "../src/attention/attention.ts";
import type { TurnState } from "../src/headless/readModel.ts";
import type { FleetState, FleetThread } from "../src/tui/fleetModel.ts";

export const NOW = Date.parse("2026-12-04T12:00:00Z");
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000));

let created = 0;

export interface Fields {
  readonly project?: string;
  readonly parent?: string;
  readonly role?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly state?: TurnState;
  readonly attach?: "running" | "opening";
  readonly attention?: number;
  readonly approval?: boolean;
  readonly held?: number;
  /** Messages waiting for it, held ones included. Defaults to `held`. */
  readonly inbox?: number;
  readonly wake?: { readonly left: number; readonly budget: number };
  /** Its isolated workspace's branch; without it, it shares its project's directory. */
  readonly branch?: string;
  readonly request?: {
    readonly text: string;
    readonly minutes: number;
    readonly requester?: string;
  };
  readonly settled?: boolean;
}

export const thread = (name: string, fields: Fields = {}): FleetThread =>
  ({
    id: name,
    name,
    project: fields.project ?? "regent",
    parent: fields.parent ?? null,
    role: fields.role ?? "worker",
    harness: fields.harness ?? "claude",
    model: fields.model ?? null,
    workspace: {
      path: `/work/${name}`,
      provider: fields.branch === undefined ? "shared" : "worktrunk",
      branch: fields.branch ?? null,
      state: "ready",
      reason: null,
    },
    mode: fields.attach === undefined ? "headless" : "attached",
    attach: fields.attach === undefined ? null : { status: fields.attach, block: null },
    turnState: fields.state ?? "idle",
    blockedOnApproval: fields.approval === true,
    heldCount: fields.held ?? 0,
    inboxCount: fields.inbox ?? fields.held ?? 0,
    attentionCount: fields.attention ?? 0,
    attentionKinds: fields.approval === true ? ["approval-pending"] : [],
    wakeBudgetLeft: fields.wake?.left ?? 5,
    wakeBudget: fields.wake?.budget ?? 5,
    servedRequest:
      fields.request === undefined
        ? null
        : {
            id: `request-${name}`,
            requester: fields.request.requester ?? "lead",
            firstLine: fields.request.text,
            openedAt: ago(fields.request.minutes),
          },
    createdAt: `2026-12-04T10:00:${String(created++).padStart(2, "0")}Z`,
    archivedAt: null,
    settledAt: fields.settled === true ? ago(1) : null,
  }) as unknown as FleetThread;

export const item = (
  of: FleetThread,
  summary: string,
  hint: string,
  kind: AttentionItemView["kind"] = "turn-failed",
): AttentionItemView => ({
  id: `item-${of.name}-${summary.length}`,
  kind,
  threadId: of.id,
  thread: `${of.project}/${of.name}`,
  summary,
  hint,
  createdAt: ago(5),
  resolvedAt: null,
  resolution: null,
});

const threads = [
  thread("lead", { role: "lead", state: "working", attach: "running", attention: 1 }),
  thread("tui-design", {
    parent: "lead",
    state: "working",
    branch: "regent/tui-design",
    request: {
      text: "Design task, not a ticket: Ben finds regent tui hideous and wants it redesigned.",
      minutes: 12,
    },
  }),
  thread("tui-research-agents", {
    parent: "tui-design",
    role: "explorer",
    harness: "pi",
    state: "working",
    request: {
      text: "Research for a redesign of a terminal UI (TUI) called regent tui.",
      minutes: 9,
    },
  }),
  thread("tui-research-narrow", {
    parent: "tui-design",
    role: "explorer",
    harness: "pi",
    state: "waiting",
    request: { text: "Research how good TUIs handle narrow terminals", minutes: 9 },
  }),
  thread("fix-peek-scroll", {
    parent: "lead",
    model: "claude-opus-5-5",
    state: "blocked-on-approval",
    branch: "regent/fix-peek-scroll",
    attention: 1,
    approval: true,
    inbox: 1,
    request: { text: "Fix #540: peek loses its scroll position on resize", minutes: 31 },
  }),
  thread("reviewer-1", { parent: "fix-peek-scroll", role: "reviewer", harness: "pi" }),
  thread("band-dots", {
    parent: "lead",
    state: "cut-off",
    branch: "regent/band-dots",
    attention: 1,
    request: { text: "Show attach state in the Claude band", minutes: 60 },
  }),
  thread("settle-key", { parent: "lead", settled: true }),
  thread("project-count", { parent: "lead", settled: true }),
  thread("old-1", { settled: true }),
  thread("old-2", { settled: true }),
  thread("style-pass", {
    project: "pi-package",
    role: "general",
    harness: "pi",
    state: "waiting",
    attention: 2,
    held: 1,
  }),
  thread("footer-fit", {
    project: "pi-package",
    parent: "style-pass",
    role: "general",
    harness: "pi",
    state: "working",
    attach: "opening",
    attention: 1,
    request: { text: "Make the footer fit at 50 columns", minutes: 3 },
  }),
];

const named = (name: string) => threads.find((each) => each.name === name)!;

/** The spec's sample fleet: 13 Threads in 2 projects, and their 6 open attention items. */
export const SAMPLE: FleetState = {
  loaded: true,
  threads,
  attention: [
    item(
      named("lead"),
      "Reply from tui-design is waiting for you",
      "Read it with regent inbox.",
      "message-to-human",
    ),
    item(
      named("fix-peek-scroll"),
      "Bash wants approval: vp test run test/peek.test.ts",
      "Approve with regent approve, or deny with regent deny.",
      "approval-pending",
    ),
    item(
      named("band-dots"),
      "band-dots was cut off mid-turn",
      "Wake it with regent send band-dots <text>.",
      "headless-failure",
    ),
    item(
      named("style-pass"),
      "style-pass asks: which theme?",
      "Answer with regent answer.",
      "question-unanswered",
    ),
    item(named("style-pass"), "A Request to style-pass failed", "See regent show style-pass."),
    item(
      named("footer-fit"),
      "footer-fit's layout failed",
      "Retry with regent attach.",
      "attach-failed",
    ),
  ],
};
