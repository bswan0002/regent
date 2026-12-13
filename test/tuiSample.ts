/**
 * The spec's sample fleet (`docs/research/tui-redesign.md`): 13 Threads in 2 projects, and the
 * attention items their `!` badges count. The fleet is invented; the TUI's frame tests draw it.
 */
import * as DateTime from "effect/DateTime";
import type { ApprovalView } from "../src/approvals/approvals.ts";
import type { AttentionItemView } from "../src/attention/attention.ts";
import type { HumanMessageView } from "../src/attention/operations.ts";
import type { PullRequestView } from "../src/pullRequests/pullRequests.ts";
import type { TurnState } from "../src/headless/readModel.ts";
import type { RequestView } from "../src/requests/operations.ts";
import type { FleetState, FleetThread } from "../src/tui/fleetModel.ts";
import type { InboxSource } from "../src/tui/inboxSource.ts";
import { ok } from "../src/tui/statusLine.ts";

export const NOW = Date.parse("2026-12-04T12:00:00Z");
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000));

let created = 0;

export interface Fields {
  readonly project?: string;
  readonly parent?: string;
  readonly role?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly effort?: string;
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
    /** More than its first line (#853): `text` unless set, or null for a Daemon that sends none. */
    readonly excerpt?: string | null;
    /** What it asks, in one line (#854), when somebody has said. */
    readonly summary?: string;
    readonly minutes: number;
    readonly requester?: string;
  };
  readonly settled?: boolean;
  /** Its directory: `/work/<name>` unless set. */
  readonly cwd?: string;
  /** The pull requests on its isolated workspace's branch (#792). */
  readonly pullRequests?: ReadonlyArray<PullRequestView>;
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
    effort: fields.effort ?? null,
    cwd: fields.cwd ?? `/work/${name}`,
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
            ...(fields.request.excerpt === null
              ? {}
              : { excerpt: fields.request.excerpt ?? fields.request.text }),
            ...(fields.request.summary === undefined ? {} : { summary: fields.request.summary }),
            openedAt: ago(fields.request.minutes),
          },
    createdAt: `2026-12-04T10:00:${String(created++).padStart(2, "0")}Z`,
    archivedAt: null,
    settledAt: fields.settled === true ? ago(1) : null,
    ...(fields.pullRequests === undefined ? {} : { pullRequests: fields.pullRequests }),
  }) as unknown as FleetThread;

/** Seen already, as most of a fleet's items are, except a Message's, which is new until read. */
const seenAt = (kind: AttentionItemView["kind"]) => (kind === "message-to-human" ? null : ago(1));

/** The fleet with every open item new, as before the user looks at any. */
export const unseen = (state: FleetState): FleetState => ({
  ...state,
  attention: state.attention.map((each) => ({ ...each, seenAt: null })),
});

export const item = (
  of: FleetThread,
  summary: string,
  hint: string,
  kind: AttentionItemView["kind"] = "turn-failed",
): AttentionItemView => ({
  id: `item-${of.name}-${summary.length}`,
  kind,
  threadId: of.id,
  thread: `${of.project}:${of.name}`,
  summary,
  hint,
  createdAt: ago(5),
  seenAt: seenAt(kind),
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
    cwd: "/home/ben/wt/regent.fix-peek-scroll",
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

/** The user's home directory in the sample, which the Inbox shows as `~`. */
export const HOME_DIR = "/home/ben";

/** An item's id as the Daemon makes it, ending in its cause key. */
export const itemId = (cause: string) => `attention:command-${cause}:${cause}`;

/** An open item as the Daemon raises it. */
const raised = (
  of: string,
  kind: AttentionItemView["kind"],
  cause: string,
  minutes: number,
  summary: string,
  hint = "",
): AttentionItemView => {
  const owner = named(of);
  return {
    id: itemId(cause),
    kind,
    threadId: owner.id,
    thread: `${owner.project}:${owner.name}`,
    summary,
    hint,
    createdAt: ago(minutes),
    seenAt: seenAt(kind),
    resolvedAt: null,
    resolution: null,
  };
};

const message = (id: string, from: string, minutes: number, body: string): HumanMessageView => {
  const sender = named(from);
  return {
    id,
    from: `${sender.project}:${sender.name}`,
    fromThreadId: sender.id,
    body,
    createdAt: ago(minutes),
    readAt: null,
  };
};

/** The Messages the sample's Threads sent you, unread, as `HumanInbox` lists them. */
export const MESSAGES: ReadonlyArray<HumanMessageView> = [
  message(
    "human:lead-1",
    "lead",
    4,
    "Opened PR #541 for the peek fix. CI is green and the reviewer found nothing blocking, so it's ready for you to merge. band-dots is still cut off; I'll retry it after the merge.",
  ),
  message(
    "human:footer-fit-1",
    "footer-fit",
    2,
    "The footer fits at 50 columns now: the right group wraps onto its own row below 60.",
  ),
];

/** A Message you have read, which `a` shows. */
export const READ_MESSAGE: HumanMessageView = {
  ...message("human:lead-0", "lead", 90, "Started the redesign; tui-design has the spec."),
  readAt: ago(80),
};

export const APPROVAL: ApprovalView = {
  id: "ap-1",
  threadId: "fix-peek-scroll",
  tool: "Bash",
  input: { command: "vp test run test/peek.test.ts" },
  title: null,
  reason: null,
  status: "pending",
  requestedAt: ago(4),
};

export const QUESTION = {
  id: "request-q1",
  kind: "question",
  requester: "pi-package/style-pass",
  requesterId: "style-pass",
  responder: "human",
  responderId: "human",
  task: "Should the footer drop the cost segment below 60 columns, or wrap it onto a second line?",
  firstLine:
    "Should the footer drop the cost segment below 60 columns, or wrap it onto a second line?",
  batchId: null,
  state: "open",
  outcome: null,
  endedBy: null,
  createdAt: ago(6),
  endedAt: null,
  ageSeconds: 360,
} as unknown as RequestView;

/**
 * The spec's Inbox (`docs/research/tui-redesign.md`, Inbox): the sample fleet's 6 open items, each
 * as the Daemon raises it, so a Thread's `!` badge counts its own.
 */
export const INBOX_SAMPLE: FleetState = {
  ...SAMPLE,
  attention: [
    raised(
      "style-pass",
      "wake-budget-spent",
      "wake-budget-spent:style-pass",
      55,
      "Wake budget spent: 1 Message is held",
      "Reset it with regent budget reset style-pass.",
    ),
    raised(
      "band-dots",
      "headless-failure",
      "headless-failure:band-dots",
      20,
      "A delivery failed after every retry: claude exited 1",
      'Message it to retry: regent send band-dots "...".',
    ),
    raised(
      "style-pass",
      "question-unanswered",
      "question-unanswered:request-q1",
      6,
      "pi-package/style-pass asked you a question (request-q1) that is still unanswered, because it has no parent: Should the footer drop the cost segment below 60 columns, or wrap it onto a second line?",
    ),
    raised(
      "fix-peek-scroll",
      "approval-pending",
      "approval:ap-1",
      4,
      "Bash wants approval: vp test run test/peek.test.ts",
      "Approve with regent approve, or deny with regent deny.",
    ),
    raised(
      "lead",
      "message-to-human",
      "message-to-human:human:lead-1",
      4,
      "regent:lead sent you a Message: Opened PR #541 for the peek fix.",
    ),
    raised(
      "footer-fit",
      "message-to-human",
      "message-to-human:human:footer-fit-1",
      2,
      "pi-package/footer-fit sent you a Message: The footer fits at 50 columns now.",
    ),
  ],
};

/** An Inbox source that knows of nothing: for tests that never open the Inbox. */
export const NO_INBOX: InboxSource = {
  messages: () => Promise.resolve([]),
  approval: (id) => Promise.reject(new Error(`No approval ${id}.`)),
  question: () => Promise.resolve(null),
  markRead: () => Promise.resolve(ok("Marked it read.")),
  answerApproval: () => Promise.resolve(ok("Answered it.")),
  answerQuestion: () => Promise.resolve(ok("Answered it.")),
  send: () => Promise.resolve(ok("Sent it.")),
  resetBudget: () => Promise.resolve(ok("Reset it.")),
};

/**
 * The sample's Inbox source: its Messages, approval, and question, each Message `x` marked, and
 * each write the Inbox's other keys sent, as `<what> <name>: <detail>`.
 */
export const sampleInbox = () => {
  const marked: Array<string> = [];
  const sent: Array<string> = [];
  const write = (line: string) => {
    sent.push(line);
    return Promise.resolve(ok(`Did ${line}.`));
  };
  const source: InboxSource = {
    messages: (all) => Promise.resolve(all ? [READ_MESSAGE, ...MESSAGES] : MESSAGES),
    approval: (id) =>
      id === APPROVAL.id ? Promise.resolve(APPROVAL) : Promise.reject(new Error(`No ${id}.`)),
    question: (id) => Promise.resolve(id === QUESTION.id ? QUESTION : null),
    markRead: (row) => {
      marked.push(row.messageId ?? "");
      return Promise.resolve(ok(`Marked the Message from ${row.name} read.`));
    },
    answerApproval: (row, choice) =>
      write(
        `approval ${row.name}: ${choice.decision === "allow" ? `allow ${choice.scope}` : `deny ${choice.reason ?? "(no reason)"}`}`,
      ),
    answerQuestion: (row, answer) => write(`answer ${row.name}: ${answer}`),
    send: (row, body) => write(`send ${row.name}: ${body}`),
    resetBudget: (row) => write(`reset ${row.name}`),
  };
  return { source, marked, sent };
};
