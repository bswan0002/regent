/**
 * What the TUI shows as new, and what it reports as seen (#869): the Inbox's and the Fleet's
 * frames over a feed the test drives, then Chat and two TUIs against a real Daemon.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { FleetState } from "../src/tui/fleetModel.ts";
import { type InboxDetails, inboxRows, itemStrip } from "../src/tui/inbox.ts";
import type { InboxSource } from "../src/tui/inboxSource.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { KEYS, renderTui } from "./tuiRender.ts";
import {
  APPROVAL,
  NOW,
  INBOX_SAMPLE as SEEN_SAMPLE,
  itemId,
  QUESTION,
  sampleInbox,
  unseen,
} from "./tuiSample.ts";

const APPROVAL_ITEM = itemId("approval:ap-1");
const QUESTION_ITEM = itemId("question-unanswered:request-q1");
const BUDGET_ITEM = itemId("wake-budget-spent:style-pass");
const FAILURE_ITEM = itemId("headless-failure:band-dots");

const INBOX_SAMPLE = unseen(SEEN_SAMPLE);

/** The sample with these items seen, as the Daemon sends it once a TUI reports them. */
const seenIn = (state: FleetState, ...ids: ReadonlyArray<string>): FleetState => ({
  ...state,
  attention: state.attention.map((item) =>
    ids.includes(item.id) ? { ...item, seenAt: "2026-12-04T11:59:00Z" } : item,
  ),
});
const details: InboxDetails = {
  messages: [],
  approvals: new Map([[APPROVAL.id, APPROVAL]]),
  questions: new Map([[QUESTION.id, QUESTION]]),
};
const ALL_SEEN = [APPROVAL_ITEM, QUESTION_ITEM, BUDGET_ITEM, FAILURE_ITEM];

/** The sample's Inbox source, recording what it reports seen beside what else it writes. */
const seeingInbox = (overrides: Partial<InboxSource> = {}) => {
  const { source, marked, sent } = sampleInbox();
  const seen: Array<string> = [];
  const see = (ids: ReadonlyArray<string>) => {
    seen.push(...ids);
    return Promise.resolve();
  };
  return { source: { ...source, see, ...overrides }, seen, marked, sent };
};
type Seeing = ReturnType<typeof seeingInbox>;

const openSample = Effect.fn("openSample")(function* (
  inbox: Seeing,
  options: { columns?: number; rows?: number; state?: FleetState; seenAfterMs?: number } = {},
) {
  const tui = yield* renderTui(options.columns ?? 140, options.rows ?? 30, {
    all: true,
    inbox: inbox.source,
    seenAfterMs: options.seenAfterMs ?? 20,
  });
  yield* tui.emit(options.state ?? INBOX_SAMPLE);
  return tui;
});
const reports = (inbox: Seeing, count: number) =>
  waitOutsideDaemon(`the TUI reports ${count} items seen`, () => inbox.seen.length >= count);

type Tui = Effect.Success<ReturnType<typeof openSample>>;
const lineOf = (tui: Tui, text: string) => tui.lines().find((line) => line.includes(text)) ?? "";

describe("what the TUI shows as new", () => {
  it.effect("counts what is open and what is new apart, and keeps seen items listed", () =>
    Effect.gen(function* () {
      const tui = yield* openSample(seeingInbox(), { seenAfterMs: 60_000 });
      expect(tui.lines()[0]).toContain("Inbox 6 · 6 new");
      expect(lineOf(tui, "■ fix-peek-scroll")).toContain("fix-peek-scroll !1•");
      expect(lineOf(tui, "◐ style-pass")).toContain("style-pass !2•");

      const seen = seenIn(INBOX_SAMPLE, APPROVAL_ITEM, QUESTION_ITEM);
      yield* tui.update({ attention: seen.attention });
      yield* tui.renders("fewer new items", () => tui.lines()[0]!.includes("Inbox 6 · 4 new"));
      // The approval still waits: its badge stays, without the mark.
      expect(lineOf(tui, "■ fix-peek-scroll")).toMatch(/fix-peek-scroll !1(?!•)/);
      // One of its two items is still new.
      expect(lineOf(tui, "◐ style-pass")).toContain("style-pass !2•");

      yield* tui.press("i");
      yield* tui.renders("the Inbox", () => lineOf(tui, "For you") !== "");
      expect(lineOf(tui, "For you")).toContain("For you · 4 · 2 new");
      expect(lineOf(tui, "Problems")).toContain("Problems · 2 · 2 new");
      expect(lineOf(tui, "■  fix-peek-scroll")).toMatch(/^ {2}■ {2}fix/);
      expect(lineOf(tui, "»• lead")).toMatch(/^ {2}»• lead/);

      const rest = seenIn(INBOX_SAMPLE, ...ALL_SEEN);
      yield* tui.update({
        attention: rest.attention.filter((item) => item.kind !== "message-to-human"),
      });
      yield* tui.renders("nothing new", () => /Inbox 4(?! ·)/.test(tui.lines()[0]!));
      expect(lineOf(tui, "For you")).toMatch(/For you · 2(?! ·)/);
      expect(lineOf(tui, "?  style-pass")).not.toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect("marks a new item a fold hides, and keeps the header's tallies at 60 columns", () =>
    Effect.gen(function* () {
      const tui = yield* openSample(seeingInbox(), { columns: 60 });
      expect(tui.lines()[0]).toMatch(/Inbox 6 +●4 ◐2 ◌1 ■1$/);
      expect(lineOf(tui, "pi-package")).toContain("!3•");
      yield* tui.update({
        attention: seenIn(INBOX_SAMPLE, ...ALL_SEEN).attention.filter(
          (item) => item.kind !== "message-to-human",
        ),
      });
      yield* tui.renders("the heading without the mark", () =>
        /!3(?!•)/.test(lineOf(tui, "pi-package")),
      );
    }).pipe(Effect.scoped),
  );
});

describe("what counts as seeing an Inbox item", () => {
  it.effect("reports only the item whose details the user rests on, once", () =>
    Effect.gen(function* () {
      const inbox = seeingInbox();
      const tui = yield* openSample(inbox);
      // It opens on the lead's Message, which the pane shows whole and leaves unread.
      yield* tui.press("i");
      yield* tui.renders("the Message", () => lineOf(tui, "From lead") !== "");
      yield* tui.press("g");
      yield* reports(inbox, 1);
      expect(inbox.seen).toEqual([APPROVAL_ITEM]);
      yield* tui.press(KEYS.down);
      yield* reports(inbox, 2);
      expect(inbox.seen).toEqual([APPROVAL_ITEM, QUESTION_ITEM]);
      // Both Messages keep to their own receipt, and a look back adds nothing.
      yield* tui.press(KEYS.up);
      yield* tui.press("G");
      yield* reports(inbox, 3);
      expect(inbox.seen).toEqual([APPROVAL_ITEM, QUESTION_ITEM, FAILURE_ITEM]);
      expect(inbox.marked).toEqual([]);
      expect(inbox.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not count an item passed on the way to another", () =>
    Effect.gen(function* () {
      const inbox = seeingInbox();
      const tui = yield* openSample(inbox, { seenAfterMs: 300 });
      yield* tui.press("i");
      yield* tui.press("G");
      yield* reports(inbox, 1);
      expect(inbox.seen).toEqual([FAILURE_ITEM]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves an arrival new until the user chooses it, with the Inbox left open", () =>
    Effect.gen(function* () {
      const inbox = seeingInbox();
      const tui = yield* openSample(inbox, { state: { ...INBOX_SAMPLE, attention: [] } });
      yield* tui.press("i");
      yield* tui.renders("an empty Inbox", () => lineOf(tui, "Nothing needs you") !== "");
      const only = (id: string) => INBOX_SAMPLE.attention.filter((item) => item.id === id);
      yield* tui.update({ attention: only(QUESTION_ITEM) });
      yield* tui.renders(
        "the question's details",
        () => lineOf(tui, "It waits until you answer") !== "",
      );
      // A second item arrives beside it. Choosing that one reports it alone.
      yield* tui.update({ attention: [...only(QUESTION_ITEM), ...only(FAILURE_ITEM)] });
      yield* tui.renders("the failure", () => lineOf(tui, "band-dots") !== "");
      yield* tui.press("G");
      yield* reports(inbox, 1);
      expect(inbox.seen).toEqual([FAILURE_ITEM]);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for the question's text, and reports again after a failed report", () =>
    Effect.gen(function* () {
      let answer: (question: typeof QUESTION) => void = () => {};
      let down = true;
      const placeholders: Array<string> = [];
      let shown = () => "";
      const seen: Array<string> = [];
      const inbox = seeingInbox({
        question: () => new Promise((resolve) => (answer = resolve)),
        see: (ids) => {
          if (shown().includes("has no parent")) placeholders.push(...ids);
          if (down) {
            down = false;
            return Promise.reject(new Error("The Daemon is gone."));
          }
          seen.push(...ids);
          return Promise.resolve();
        },
      });
      const state = {
        ...INBOX_SAMPLE,
        attention: INBOX_SAMPLE.attention.filter((item) => item.id === QUESTION_ITEM),
      };
      const tui = yield* openSample(inbox, { state });
      shown = () => tui.lines().join(" ");
      yield* tui.press("i");
      yield* tui.renders("the summary in its place", () => lineOf(tui, "has no parent") !== "");
      answer(QUESTION);
      yield* waitOutsideDaemon("the report again", () => seen.length > 0);
      expect(seen).toEqual([QUESTION_ITEM]);
      expect(placeholders).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports another item at once while one keeps failing", () =>
    Effect.gen(function* () {
      let failures = 0;
      const seen: Array<string> = [];
      const inbox = seeingInbox({
        see: (ids) => {
          if (ids.includes(APPROVAL_ITEM)) {
            failures++;
            return Promise.reject(new Error("The Daemon is gone."));
          }
          seen.push(...ids);
          return Promise.resolve();
        },
      });
      const tui = yield* openSample(inbox);
      yield* tui.press("i");
      yield* tui.press("g");
      // By now the next try for the approval is seconds away.
      yield* waitOutsideDaemon("two failures", () => failures >= 2);
      yield* tui.press(KEYS.down);
      yield* waitOutsideDaemon("the question's report", () => seen.length > 0, { timeoutMs: 700 });
      expect(seen).toEqual([QUESTION_ITEM]);
    }).pipe(Effect.scoped),
  );

  it("reads nothing in a strip too narrow to show the item's text", () => {
    const rows = inboxRows({
      attention: INBOX_SAMPLE.attention,
      threads: INBOX_SAMPLE.threads,
      details,
      showRead: false,
      project: null,
    });
    for (const id of ALL_SEEN) {
      const row = rows.find((each) => each.key === id)!;
      const legible = (width: number) =>
        itemStrip(row, { now: NOW, details }, width).legible === true;
      expect([id, legible(2)]).toEqual([id, false]);
      expect([id, legible(3)]).toEqual([id, false]);
      expect([id, legible(40)]).toEqual([id, true]);
    }
  });

  it.effect("reports nothing from the Fleet, whose detail names the same items", () =>
    Effect.gen(function* () {
      const inbox = seeingInbox();
      const tui = yield* openSample(inbox);
      yield* tui.select("band-dots");
      yield* tui.renders("its item in the detail", () => lineOf(tui, "A delivery failed") !== "");
      yield* tui.select("style-pass");
      yield* tui.press("i");
      yield* reports(inbox, 1);
      // `i` opened the Thread's oldest item.
      expect(inbox.seen).toEqual([BUDGET_ITEM]);
    }).pipe(Effect.scoped),
  );
});
