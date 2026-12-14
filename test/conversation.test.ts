import { describe, expect, it } from "@effect/vitest";
import { turnActivity } from "../src/chat/activity.ts";
import {
  conversationRows,
  emptyConversation,
  previousPage,
  receive,
  toLatest,
} from "../src/chat/conversation.ts";
import type { ChatEntry, NativeEvent, RecordedEvent } from "../src/chat/operations.ts";

const row = (id: string, at = 10, props: Partial<ChatEntry> = {}): ChatEntry => ({
  id,
  at,
  kind: "assistant",
  text: id,
  ...props,
});
const session = "session";
const recorded = (items: ChatEntry[], edge?: number): RecordedEvent => ({
  session,
  items,
  type: "recorded",
  previousSession: false,
  ...(edge === undefined ? {} : { before: { at: edge, row: 1, source: 0 } }),
});
const native = (items: ChatEntry[], before?: string): NativeEvent => ({
  session,
  items,
  type: "native",
  ...(before ? { before } : {}),
});
const start = receive(emptyConversation, recorded([]));
const viewOf = (r: RecordedEvent, n: NativeEvent) => receive(receive(start, r), n);

describe("a Chat conversation", () => {
  it("uses the common time range and pages the shallower side, including over empty pages", () => {
    const first = receive(start, recorded([row("6", 6), row("9", 9)], 6));
    expect(conversationRows(first).map((r) => r.id)).toEqual(["6", "9"]);
    let view = receive(first, native([row("8", 8)], "eight"));
    expect(conversationRows(view).map((r) => r.id)).toEqual(["8", "9"]);
    expect(previousPage(view)).toEqual({ session, native: "eight" });
    view = receive(view, native([], "seven"), previousPage(view));
    expect(previousPage(view)).toEqual({ session, native: "seven" });
    view = receive(view, native([row("4", 4)], "four"), previousPage(view));
    expect(conversationRows(view).map((r) => r.id)).toEqual(["6", "8", "9"]);
    expect(previousPage(view)).toEqual({ session, recorded: { at: 6, row: 1, source: 0 } });
    view = receive(view, recorded([row("2", 2)]), previousPage(view));
    expect(conversationRows(view).map((r) => r.id)).toEqual(["4", "6", "8", "9"]);
    view = receive(view, native([row("1", 1)]), previousPage(view));
    expect(previousPage(view)).toBeUndefined();
    expect(conversationRows(view).map((r) => r.id)).toEqual(["1", "2", "4", "6", "8", "9"]);
  });

  it("keeps equal replies, attaches completion to the live row, and preserves all anchor ids", () => {
    const part = { text: "Yes." };
    const entries = [
      row("turn1", 11, { ...part, startedAt: 9 }),
      row("turn2", 14, { ...part, startedAt: 12 }),
    ];
    const view = viewOf(
      recorded(entries),
      native([
        row("a", 10, { ...part, nativeId: "1" }),
        row("tool", 12, { kind: "tool", text: "read", toolId: "call" }),
        row("b", 13, { ...part, nativeId: "2" }),
      ]),
    );
    const latest = receive(view, {
      session,
      type: "live",
      clipped: false,
      items: [
        row("stream", 12, { kind: "tool", text: "read", toolId: "call", status: "done" }),
        row("draft", 13, { ...part, nativeId: "2" }),
      ],
    });
    expect(conversationRows(latest)).toMatchObject([
      { id: "turn1", aliases: ["a"] },
      { id: "tool", status: "done", aliases: ["stream"] },
      { id: "turn2", aliases: ["b", "draft"] },
    ]);
    expect(
      conversationRows(receive(latest, { session, type: "live", items: [], clipped: false })),
    ).toHaveLength(3);
  });

  it("attributes bare agent commands and Regent notices to the recorded sender", () => {
    for (const [author, text] of [
      ["fixture/reviewer", "/check quality"],
      ["fixture/reviewer", "$review now"],
      ["regent", "Wait finished"],
    ] as const) {
      const sent = row("sent", 10, { kind: "message", text, author, deliveredAt: 12 });
      const echo = row("native", 12, { kind: "user", text });
      const rows = conversationRows(viewOf(recorded([sent]), native([echo])));
      expect(rows).toMatchObject([{ id: sent.id, author, aliases: [echo.id] }]);
    }
  });

  it("shows a Message with a mentioned path once, as it was written", () => {
    const mentions = [{ kind: "file", target: "a.ts", start: 4, end: 9 }] as const;
    const text = "fix @a.ts now";
    const sent = row("sent", 10, {
      kind: "message",
      text,
      author: "human",
      mentions,
      deliveredAt: 12,
    });
    const echo = row("native", 12, { kind: "user", text: "fix `a.ts` now" });
    const typed = row("typed", 13, { kind: "user", text });
    const rows = conversationRows(viewOf(recorded([sent]), native([echo, typed])));
    expect(rows).toMatchObject([{ id: "sent", text, aliases: ["native"] }, { id: "typed" }]);
  });

  it("keeps a prompt the human typed beside an agent's identical command", () => {
    const text = "/check quality";
    const sent = row("sent", 10, { kind: "message", text, author: "reviewer", deliveredAt: 12 });
    const typed = row("typed", 13, { kind: "user", text, author: "human" });
    const rows = conversationRows(viewOf(recorded([sent]), native([typed])));
    expect(rows).toMatchObject([
      { id: "sent", author: "reviewer" },
      { id: "typed", author: "human" },
    ]);
  });

  it("only joins the named final when a previous session replied with the same text", () => {
    const text = "Done.";
    const final = row("turn:old", 3, { text });
    const reply = row("reply:old", 3, { kind: "reply", text, finalId: final.id });
    const current = row("current", 3, { kind: "assistant", text });
    const other = row("turn:other", 3, { text });
    const view = viewOf(recorded([other, final, reply]), native([current]));
    expect(conversationRows(view)).toEqual([other, { ...reply, aliases: [final.id] }, current]);
  });

  it("does not collapse a pending Message, a historical final or another equal attached prompt", () => {
    const recordedRows = [
      row("pending", 1, { kind: "message", text: "run", author: "human" }),
      row("sent", 2, { kind: "message", text: "run", author: "human", deliveredAt: 3 }),
      row("old", 4, { text: "ok" }),
    ];
    const view = viewOf(
      recorded(recordedRows),
      native([
        row("typed", 1, { text: "run", kind: "user" }),
        row("echo", 3, { text: "run", kind: "user" }),
        row("current", 4, { text: "ok" }),
      ]),
    );
    expect(conversationRows(view).map((r) => r.id)).toEqual([
      "pending",
      "typed",
      "sent",
      "old",
      "current",
    ]);
  });

  it("reconciles overlapping snapshots, discards a superseded suffix, and does not bridge disconnected pages", () => {
    const v = viewOf(recorded([]), native([row("1", 1), row("2", 2), row("3", 3)], "1"));
    const updated = receive(v, native([row("2", 2, { text: "changed" }), row("4", 4)], "2"));
    expect(conversationRows(updated).map((r) => r.text)).toEqual(["1", "changed", "4"]);
    const request = previousPage(updated);
    const gap = receive(updated, native([row("100", 100)], "100"));
    expect(previousPage(gap)).toEqual({ session, native: "100" });
    expect(conversationRows(gap).map((r) => r.id)).toEqual(["100"]);
    expect(receive(gap, native([row("0", 0)]), request)).toBe(gap);
    const changed = receive(gap, { ...recorded([]), session: "other", previousSession: true });
    expect(receive(changed, native([row("late")]))).toBe(changed);
    expect(conversationRows(changed)).toEqual([]);
  });

  it("can read far beyond the retained window and jump back to the latest update", () => {
    let view = viewOf(recorded([]), native([row("top", 5000)], "more"));
    for (let i = 49; i >= 0; i--) {
      const rows = Array.from({ length: 100 }, (_, r) => row(String(i * 100 + r), i * 100 + r));
      view = receive(view, native(rows, String(i)), previousPage(view));
    }
    expect(view.until).toBeDefined();
    expect(view.native!.items.length).toBeLessThanOrEqual(1024);
    expect(conversationRows(view)[0]?.id).toBe("0");
    view = receive(view, native([row("latest", 6000)], "newer"));
    expect(conversationRows(view)[0]?.id).toBe("0");
    expect(conversationRows(toLatest(view)).at(-1)?.id).toBe("latest");
  });
});

describe("the live to recorded handoff", () => {
  it("pairs a minute-long pi stream by completion time while keeping the original anchor", () => {
    const chat = turnActivity("pi", "fixture", "gen");
    chat.update({ type: "text-delta", textId: "pi:1", text: "f" }, 1000);
    const draft = chat.snapshot().items[0]!;
    chat.update(
      { type: "activity", activity: { kind: "text", textId: "pi:1", text: "finished" } },
      64000,
    );
    const nativeRows = [
      row("prior", 900, { text: "finished", nativeId: "old" }),
      row("log", 64000, { text: "finished", nativeId: "new" }),
    ];
    const v = receive(
      viewOf(
        recorded([row("turn", 65000, { text: "finished", startedAt: 1000 })]),
        native(nativeRows),
      ),
      { ...chat.snapshot(), session },
    );
    expect(conversationRows(v).map((item) => [item.id, item.aliases])).toEqual([
      ["prior", undefined],
      ["turn", ["log", draft.id]],
    ]);
    expect(chat.snapshot().items[0]).toMatchObject({ id: draft.id, at: 1000, completedAt: 64000 });
    expect(chat.snapshot().items[0]?.nativeId).toBeUndefined();
  });

  it("never pairs equal assistant text over disagreeing native keys", () => {
    const notes = [
      row("n1", 50, { text: "OK", nativeId: "a" }),
      row("n2", 51, { text: "OK", nativeId: "b" }),
    ];
    const v = receive(viewOf(recorded([]), native(notes)), {
      type: "live",
      session,
      clipped: false,
      items: [
        row("same", 50, { text: "OK", nativeId: "a" }),
        row("different", 52, { text: "OK", nativeId: "c" }),
      ],
    });
    expect(conversationRows(v).map((item) => [item.id, item.aliases])).toEqual([
      ["n1", ["same"]],
      ["n2", undefined],
      ["different", undefined],
    ]);
  });

  it.each(["codex", "pi"])(
    "prefers the complete native body when %s live and Regent rows are clipped",
    (harness) => {
      const text = "A".repeat(32_767) + "👋" + "z".repeat(5000);
      const chat = turnActivity(harness, "fixture", "gen");
      const part = harness === "codex" ? { nativeId: "one" } : { textId: "one" };
      chat.update({ type: "text-delta", ...part, text }, 50);
      chat.update({ type: "activity", activity: { kind: "text", ...part, text } }, 100);
      const final = row("turn", 150, {
        startedAt: 45,
        clipped: true,
        text: "A".repeat(32_767) + "\n[… truncated]",
      });
      const live = { ...chat.snapshot(), session };
      const log = row("log", 100, { nativeId: harness === "codex" ? "one" : "pi-message", text });
      const fresh = receive(start, live);
      const visible = conversationRows(receive(fresh, recorded([final])));
      expect(visible.map((r) => r.id)).toEqual(["turn"]);
      const full = conversationRows(receive(receive(fresh, native([log])), recorded([final])));
      expect(full.map((r) => r.id)).toEqual(["turn"]);
      expect(full[0]!.text === text).toBe(true);
      expect(live.items[0]!.text.isWellFormed()).toBe(true);
      expect(live.items[0]!.clipped).toBe(true);
      expect(live.items[0]!.text.length).toBeLessThanOrEqual(32_768);
    },
  );

  it("keeps an unrecorded active stream visible across a newer native page edge", () => {
    const view = viewOf(
      recorded([row("prompt", 1)], 1),
      native([row("tool", 90, { kind: "tool" })], "tool-anchor"),
    );
    const live = receive(view, {
      type: "live",
      session,
      clipped: false,
      items: [row("active", 30, { status: "streaming" })],
    });
    expect(conversationRows(live).map((r) => r.id)).toEqual(["active", "tool"]);
  });

  it("retains a reading window when an incoming tail would overflow it", () => {
    let view = viewOf(recorded([]), native([row("top", 1024)], "cursor-top"));
    for (let i = 15; i > 0; i--) {
      const rows = Array.from({ length: 64 }, (_, n) => row(String(i * 64 + n), i * 64 + n));
      view = receive(view, native(rows, String(i)), previousPage(view), true);
    }
    const marker = conversationRows(view)[0]!.id;
    const incoming = native(
      [row("top", 1024), ...Array.from({ length: 64 }, (_, n) => row(String(1025 + n), 1025 + n))],
      "fresh",
    );
    view = receive(view, incoming, undefined, true);
    expect(view.until).toBeDefined();
    expect(conversationRows(view)[0]!.id).toBe(marker);
    expect(previousPage(view)).toEqual({ session, native: "1" });
    expect(conversationRows(toLatest(view)).at(-1)!.id).toBe("1088");
  });
});

describe("native order and withdrawn text", () => {
  it("keeps OpenCode text and tool parts sharing a timestamp in transcript order on completion", () => {
    const log = native([
      row("m:0", 2000, { text: "Checking", nativeId: "m:0" }),
      row("call", 2000, { text: "read", kind: "tool", toolId: "read" }),
      row("m:1", 2000, { text: "Done", nativeId: "m:1" }),
    ]);
    const view = receive(viewOf(recorded([]), log), {
      type: "live",
      session,
      clipped: false,
      items: [
        row("first", 2001, { text: "Checking", nativeId: "m:0" }),
        row("running", 3000, { text: "read", kind: "tool", toolId: "read", status: "done" }),
        row("last", 9000, { text: "Done", nativeId: "m:1" }),
      ],
    });
    const final = receive(view, recorded([row("turn", 10000, { text: "Done", startedAt: 1000 })]));
    expect(conversationRows(final).map((item) => item.id)).toEqual(["m:0", "call", "turn"]);
    expect(conversationRows(final).at(-1)!.aliases).toEqual(["m:1", "last"]);
  });

  it("reserves stable keys before pairing unkeyed legacy text", () => {
    const log = native([
      row("a", 1, { text: "OK", nativeId: "call:1" }),
      row("b", 2, { text: "OK", nativeId: "call:2" }),
    ]);
    const view = receive(viewOf(recorded([]), log), {
      type: "live",
      session,
      clipped: false,
      items: [
        row("exact", 2, { text: "OK", nativeId: "call:2" }),
        row("legacy", 1, { text: "OK" }),
      ],
    });
    expect(conversationRows(view).map((item) => item.aliases)).toEqual([["legacy"], ["exact"]]);
  });

  it("lets a restriction straddling a page boundary withdraw both saved and live copies", () => {
    const reply = row("log", 51, { text: "withdrawn", nativeId: "x" });
    const prior = receive(viewOf(recorded([]), native([reply], "older")), {
      type: "live",
      session,
      clipped: false,
      driven: true,
      items: [{ ...reply, id: "draft" }],
    });
    const restriction = row("log", 50, { text: "Unavailable", nativeId: "x", kind: "notice" });
    const view = receive(prior, native([restriction]), previousPage(prior));
    expect(conversationRows(view)).toMatchObject([{ kind: "notice", text: "Unavailable" }]);
    expect(JSON.stringify(view)).not.toContain("withdrawn");
  });

  it("keeps an unavailable notice even after a duplicate authoritative text event", () => {
    const chat = turnActivity("codex", "fixture", "gen");
    const complete = { kind: "text" as const, text: "withdrawn", nativeId: "x" };
    chat.update({ type: "activity", activity: { ...complete, text: "", hidden: true } }, 50);
    chat.update({ type: "activity", activity: complete }, 51);
    const overlay = receive(
      viewOf(recorded([]), native([row("log", 50, { text: "withdrawn", nativeId: "x" })])),
      { ...chat.snapshot(), session },
    );
    expect(conversationRows(overlay)).toMatchObject([
      { kind: "notice", text: "Assistant message unavailable" },
    ]);
  });

  it("keeps latest out of a detached page but retracts a hidden row immediately", () => {
    const active = row("draft", 0, { text: "withdrawn", status: "streaming", nativeId: "x" });
    const view = receive(
      { ...start, until: 100 },
      { type: "live", session, clipped: false, items: [active] },
    );
    expect(conversationRows(view)).toEqual([]);
    const detached = {
      ...receive(start, { type: "live" as const, session, clipped: false, items: [active] }),
      until: 100,
    };
    const withdrawn = receive(detached, {
      type: "live",
      session,
      clipped: false,
      items: [
        row("draft", 0, { text: "Assistant message unavailable", kind: "notice", nativeId: "x" }),
        row("new", 101),
      ],
    });
    expect(conversationRows(withdrawn)).toMatchObject([
      { kind: "notice", text: "Assistant message unavailable" },
    ]);
    expect(conversationRows(toLatest(withdrawn)).map((item) => item.id)).toEqual(["draft", "new"]);
  });
});

describe("bounded reading and reconnection", () => {
  const batch = (at: number) => [row(String(at), at), row(String(at + 1), at + 1)];
  const page = (at: number) => native(batch(at), "before " + at);
  const initial = viewOf(recorded([]), page(11));
  const middle = receive(initial, page(9), previousPage(initial));
  const reading = receive(middle, page(7), previousPage(middle));
  const ids = (view: typeof initial) => conversationRows(view).map((item) => item.id);

  it("preserves a deep reading position across several bursts and reconnects through the gap", () => {
    let view = receive(reading, page(17), undefined, true);
    expect(view.until).toBe(12);
    expect(previousPage(view)).toEqual({ session, native: "before 7" });
    view = receive(view, page(19), undefined, true);
    view = receive(view, page(5), previousPage(view));
    expect(ids(view)).toEqual(["5", "6", "7", "8", "9", "10", "11", "12"]);
    view = toLatest(view);
    expect(ids(view)).toEqual(["19", "20"]);
    for (let at = 17; at >= 7; at -= 2) view = receive(view, page(at), previousPage(view));
    expect(ids(view)).toEqual(
      ids(reading).concat(["13", "14", "15", "16", "17", "18", "19", "20"]),
    );
  });

  it("separates both sources at a missed seam, even when timestamps tie", () => {
    const snapshot = viewOf(recorded([row("prompt", 4), row("answer", 11)], 4), page(9));
    let view = receive(snapshot, recorded([row("later", 11)], 11), undefined, true);
    view = receive(view, page(21), undefined, true);
    expect(view.until).toBe(11);
    expect(ids(view)).toEqual(["9", "10", "answer"]);
    expect(ids(toLatest(view))).toEqual(["21", "22"]);
    expect(previousPage(toLatest(view))).toEqual({ session, native: "before 21" });
  });

  it("keeps the last good transcript and retry cursor through failed reads, including while detached", () => {
    const failed = { ...native([]), warning: "Native history unavailable" };
    const transient = receive(reading, failed, undefined, true);
    expect(ids(transient)).toEqual(ids(reading));
    expect(transient.native?.warning).toBe(failed.warning);
    const retry = receive(transient, failed, previousPage(transient));
    expect(previousPage(retry)).toEqual(previousPage(reading));
    const recovered = receive(retry, page(5), previousPage(retry));
    expect(ids(recovered)).toEqual(["5", "6", ...ids(reading)]);
    expect(recovered.native?.warning).toBeUndefined();
    const detached = receive(recovered, page(21), undefined, true);
    const offline = receive(detached, failed, undefined, true);
    expect(ids(offline)).toEqual(ids(recovered));
    expect(ids(toLatest(offline))).toEqual(["21", "22"]);
    expect(toLatest(offline).native?.warning).toBe(failed.warning);
    const again = receive(offline, page(22), undefined, true);
    expect(toLatest(again).native?.warning).toBeUndefined();
  });

  it("discards held native and live text when a cursor, source or active branch has changed", () => {
    const current = receive(reading, { ...page(11), source: "old" });
    const active = receive(current, {
      type: "live",
      session,
      clipped: false,
      items: [row("draft", 12)],
    });
    const detached = receive(active, { ...page(21), source: "old" }, undefined, true);
    expect(ids(detached)).toContain("draft");
    const newer = receive(detached, { ...page(31), source: "new" }, undefined, true);
    expect(ids(newer)).toEqual(["31", "32"]);
    expect(ids(toLatest(newer))).toEqual(ids(newer));
    expect(newer.native?.warning).toContain("changed");
    const undo = receive(
      detached,
      { ...native([]), invalidated: true, warning: "undo" },
      previousPage(detached),
    );
    expect(ids(undo)).toEqual([]);
    expect(undo.native?.warning).toBe("undo");
    const rollback = receive(detached, { ...page(3), source: "old" }, undefined, true);
    expect(ids(rollback)).toEqual(["3", "4"]);
    expect(rollback.until).toBeUndefined();
    expect(ids(receive(detached, native([])))).toEqual([]);
  });

  it("keeps independent Driver activity if the harness has never stored native history", () => {
    const noFile = { ...native([]), invalidated: true, warning: "Native history unavailable" };
    const active = receive(start, {
      session,
      type: "live",
      clipped: false,
      items: [row("draft", 41, { status: "streaming" })],
    });
    const first = receive(active, noFile);
    expect(ids(first)).toEqual(["draft"]);
    expect(ids(receive(first, noFile))).toEqual(["draft"]);
  });

  it("never brings back a retracted item through a stale transcript refresh and idle eviction", () => {
    const item = row("logged", 42, { nativeId: "entry", text: "withdrawn" });
    const view = viewOf(recorded([]), native([item]));
    const hidden = receive(view, {
      session,
      type: "live",
      clipped: false,
      items: [row("draft", 41, { nativeId: "entry", kind: "notice", text: "Unavailable" })],
    });
    const stale = receive(hidden, native([item]));
    const idle = receive(stale, { session, type: "live", clipped: false, items: [] });
    expect(conversationRows(idle)).toMatchObject([{ id: "logged", text: "Unavailable" }]);
    expect(conversationRows(receive(idle, native([item])))).toMatchObject([
      { id: "logged", text: "Unavailable" },
    ]);
  });

  it("applies a withdrawal before accepting a rewound native branch", () => {
    const item = row("logged", 42, { nativeId: "entry", text: "withdrawn" });
    const hidden = receive(viewOf(recorded([]), native([item, row("later", 43)])), {
      session,
      type: "live",
      clipped: false,
      items: [row("draft", 41, { nativeId: "entry", kind: "notice", text: "Unavailable" })],
    });
    const rewound = receive(hidden, native([item]));
    expect(conversationRows(rewound)).toMatchObject([{ id: "logged", text: "Unavailable" }]);
    expect(conversationRows(toLatest(rewound))).toEqual(conversationRows(rewound));
  });

  it("keeps following a separate TUI when its transcript resets", () => {
    const view = receive(viewOf(recorded([]), { ...page(1), source: "a" }), {
      session,
      type: "live",
      clipped: false,
      driven: false,
      items: [],
    });
    for (const tail of [
      native([]),
      { ...native([]), invalidated: true },
      { ...page(3), source: "b" },
    ]) {
      const next = receive(view, tail);
      expect(next.latest.live).toMatchObject({ driven: false, items: [] });
    }
  });

  it("redacts the same native response across a detached live window and the reverse", () => {
    const item = row("logged", 42, { nativeId: "entry", text: "withdrawn" });
    const withdrawn = { nativeId: "entry", text: "Unavailable", kind: "notice" as const };
    const view = viewOf(recorded([]), native([item]));
    const hiddenLive = receive(
      { ...view, until: 42 },
      {
        session,
        type: "live",
        clipped: false,
        items: [row("draft", 41, withdrawn)],
      },
    );
    expect(conversationRows(hiddenLive)).toMatchObject([{ id: "logged", text: "Unavailable" }]);
    const draft = receive(start, {
      session,
      type: "live",
      clipped: false,
      items: [{ ...item, id: "draft" }],
    });
    const hiddenNative = receive({ ...draft, until: 42 }, native([row("logged", 42, withdrawn)]));
    expect(conversationRows(hiddenNative)).toMatchObject([{ id: "draft", text: "Unavailable" }]);
  });

  it("limits dense transcripts by hard breaks, retaining the whole requested page and the latest tail", () => {
    const text = "x\n".repeat(4000);
    let view = viewOf(recorded([]), native([row("10", 10, { text })], "before10"));
    for (let i = 9; i >= 1; i--) {
      view = receive(view, native([row(String(i), i, { text })], "before" + i), previousPage(view));
    }
    expect(view.native!.items.map((r) => r.id)).toEqual(["1", "2", "3", "4"]);
    expect(previousPage(view)?.native).toBe("before1");
    expect(toLatest(view).native?.items.map((r) => r.id)).toEqual(["10"]);
  });

  it("counts the paired Question as well as each short answer against the reading budget", () => {
    const question = "x".repeat(4096);
    let view = viewOf(recorded([row("new", 1000)], 1000), native([]));
    for (let i = 990; i >= 600; i -= 10) {
      const rows = Array.from({ length: 10 }, (_, j) =>
        row(String(i + j), i + j, {
          kind: "message",
          text: "Y",
          question,
        }),
      );
      view = receive(view, recorded(rows, i), previousPage(view));
    }
    expect(view.until).toBeDefined();
    expect(view.recorded!.items).toHaveLength(255);
    expect(ids(view)[0]).toBe("600");
    expect(ids(toLatest(view))).toEqual(["new"]);
  });
});

describe("normalization at the seam", () => {
  it.each(["Done\r\nagain", "\x1b[32mDone\x1b[0m\nagain"])(
    "pairs the normalized pi final through idle eviction",
    (text) => {
      const view = viewOf(
        recorded([row("turn", 50, { text, startedAt: 1 })]),
        native([row("native", 49, { text: "Done\nagain", nativeId: "n" })]),
      );
      expect(conversationRows(view)).toMatchObject([{ id: "turn", aliases: ["native"] }]);
      const live = receive(view, {
        session,
        type: "live",
        clipped: false,
        items: [row("draft", 48, { text })],
      });
      expect(conversationRows(live)).toMatchObject([{ id: "turn", aliases: ["native", "draft"] }]);
    },
  );

  it("pairs a keyed completion with a legacy unkeyed event only inside the save window", () => {
    const text = "Hello there";
    const view = viewOf(
      recorded([row("turn", 10000, { text, startedAt: 9800 })]),
      native([row("older", 1, { text }), row("event:123", 9900, { text })]),
    );
    const result = receive(view, {
      type: "live",
      session,
      clipped: false,
      items: [
        row("unmatched", 9000, { text, nativeId: "a" }),
        row("draft", 9900, { text, nativeId: "b" }),
      ],
    });
    expect(conversationRows(result).map((item) => [item.id, item.aliases])).toEqual([
      ["older", undefined],
      ["unmatched", undefined],
      ["turn", ["event:123", "draft"]],
    ]);
  });
});

describe("final identity", () => {
  const text = "All done.";
  const withheld = row("native:x", 102, {
    kind: "notice",
    nativeId: "x",
    text: "Assistant message unavailable",
  });
  const saved = row("native:x", 102, { text, nativeId: "x" });
  const block = row("draft", 101, { text, nativeId: "x" });
  const ongoing = { type: "live" as const, session, clipped: false, items: [block] };
  const turn = row("turn:1", 105, { text, nativeId: "x", startedAt: 100 });
  const inbox = row("reply:sent", 106, { kind: "reply", text, unread: "sent" });
  const unrelated = row("turn:2", 109, { text, nativeId: "y", startedAt: 106 });

  it("withdraws the matching recorded final, leaving identical correspondence and other turns alone", () => {
    const base = recorded([turn, inbox, unrelated]);
    const view = receive(viewOf(base, native([saved])), ongoing);
    expect(conversationRows(view)).toMatchObject([
      { id: turn.id, aliases: [saved.id, block.id] },
      inbox,
      unrelated,
    ]);
    const hidden = receive(view, native([withheld]));
    const check = (v: typeof view) => {
      expect(conversationRows(v)).toMatchObject([
        { kind: "notice", text: withheld.text },
        inbox,
        unrelated,
      ]);
      expect(v.recorded?.items[0]?.text).not.toBe(text);
      expect(v.latest.recorded?.items[0]?.text).not.toBe(text);
    };
    check(hidden);
    check(receive(receive(receive(hidden, base), ongoing), native([saved])));
    const detached = receive({ ...view, until: 110 }, native([withheld]));
    check(detached);
    check(toLatest(detached));
    check(receive(view, { ...ongoing, items: [{ ...withheld, id: block.id }] }));
  });

  it("remembers the recorded alias of a previously paired block without a persisted id", () => {
    const unkeyed = recorded([row("turn:old", 105, { text, startedAt: 100 })]);
    const shown = receive(viewOf(unkeyed, native([saved])), ongoing);
    expect(conversationRows(shown)).toMatchObject([
      { id: "turn:old", aliases: [saved.id, block.id] },
    ]);
    const hidden = receive(shown, native([withheld]));
    expect(conversationRows(hidden)).toMatchObject([{ text: withheld.text }]);
    expect(JSON.stringify(receive(hidden, unkeyed))).not.toContain(text);
  });

  it("withdraws a linked keyless native block when the live Driver supplies its id", () => {
    const copy = row("offset:123", 102, { text });
    const shown = receive(viewOf(recorded([turn]), native([copy])), ongoing);
    expect(conversationRows(shown)).toMatchObject([{ id: turn.id, aliases: [copy.id, block.id] }]);
    const hidden = receive(shown, { ...ongoing, items: [{ ...withheld, id: block.id }] });
    expect(JSON.stringify(hidden)).not.toContain(text);
    const stale = receive(receive(hidden, native([copy])), { ...ongoing, items: [] });
    expect(conversationRows(stale)).toMatchObject([{ text: withheld.text }]);
  });

  it("withdraws a keyless native alias without retained Driver activity", () => {
    const copy = row("offset:123", 102, { text });
    const older = row("offset:1", 1, { text });
    const shown = viewOf(recorded([turn]), native([older, copy]));
    expect(conversationRows(shown)).toMatchObject([older, { id: turn.id, aliases: [copy.id] }]);
    const hidden = receive(shown, { ...ongoing, items: [{ ...withheld, id: block.id }] });
    expect(conversationRows(hidden)).toMatchObject([older, { text: withheld.text }]);
    const stale = receive(receive(hidden, native([older, copy])), { ...ongoing, items: [] });
    expect(conversationRows(stale)).toMatchObject([older, { text: withheld.text }]);
    const paged = viewOf(recorded([turn]), native([copy], "prev"));
    const previous = receive(paged, native([withheld]), previousPage(paged));
    expect(conversationRows(previous)).toMatchObject([{ text: withheld.text }]);
    expect(JSON.stringify(previous)).not.toContain(text);
  });

  it("carries a withdrawal at a legacy offset back to its keyed final", () => {
    const copy = row("event:12", 102, { text });
    const shown = viewOf(recorded([turn]), native([copy]));
    const hidden = receive(
      shown,
      native([row(copy.id, copy.at, { kind: "notice", text: withheld.text })]),
    );
    expect(conversationRows(hidden).map((item) => item.text)).toEqual([withheld.text]);
    expect(JSON.stringify(hidden)).not.toContain(text);
    expect(JSON.stringify(receive(receive(hidden, recorded([turn])), ongoing))).not.toContain(text);
  });

  it("keeps a learned legacy link when the next turn evicts the live commentary", () => {
    const a = row("event:84", 102, { text });
    const independent = row("event:2", 1, { text });
    const original = viewOf(recorded([]), native([independent, a]));
    const shown = receive(original, ongoing);
    expect(conversationRows(shown)).toMatchObject([independent, { id: a.id, aliases: [block.id] }]);
    const evicted = receive(shown, { ...ongoing, items: [] });
    const refreshed = receive(evicted, native([independent, a]));
    for (const view of [refreshed, { ...refreshed, until: 200 }]) {
      const hidden = receive(view, native([independent, a, withheld]));
      expect(conversationRows(hidden).map((r) => r.text)).toEqual([text, withheld.text]);
      expect(conversationRows(toLatest(hidden)).map((r) => r.text)).toEqual([text, withheld.text]);
      expect(
        conversationRows(receive(hidden, native([independent, a]))).map((r) => r.text),
      ).toEqual([text, withheld.text]);
    }
    const another = { ...recorded([]), session: "new" };
    const replacement = receive(receive(refreshed, another), {
      ...native([a, withheld]),
      session: "new",
    });
    expect(conversationRows(replacement).map((r) => r.text)).toEqual([text, withheld.text]);
  });

  it("does not carry a learned offset onto another rollout in the same session", () => {
    const copy = row("event:84", 102, { text });
    const shown = receive(viewOf(recorded([]), { ...native([copy]), source: "old" }), ongoing);
    const evicted = receive(shown, { ...ongoing, items: [] });
    const replacement = receive(evicted, { ...native([copy, withheld]), source: "new" });
    expect(conversationRows(replacement).map((r) => r.text)).toEqual([text, withheld.text]);
  });

  it("keeps the Driver key when a full legacy block replaces a clipped live copy", () => {
    const full = row("offset:123", 102, { text: text.repeat(6000) });
    const clipped = { ...block, text: full.text.slice(0, 32768), clipped: true };
    const shown = receive(viewOf(recorded([]), native([full])), { ...ongoing, items: [clipped] });
    expect(conversationRows(shown).map((item) => item.id)).toEqual([full.id]);
    const hidden = receive(shown, { ...ongoing, items: [{ ...withheld, id: block.id }] });
    expect(conversationRows(hidden).map((item) => item.kind)).toEqual(["notice"]);
    expect(JSON.stringify(hidden)).not.toContain(text);
  });

  it("keeps a visible keyless native answer on page one while its ledger key is unresolved", () => {
    const copy = row("event:12", 102, { text });
    const shown = viewOf(recorded([turn]), native([copy], "prev"));
    expect(conversationRows(shown).map((row) => row.text)).toEqual([text]);
    const replay = receive(shown, ongoing);
    expect(conversationRows(replay).map((row) => row.text)).toEqual([text]);
    expect(
      conversationRows(receive(replay, native([withheld]), previousPage(replay))),
    ).toMatchObject([{ text: withheld.text }]);
  });

  it("does not flash a keyed final deferred to an earlier page when timestamps tie", () => {
    const first = receive(emptyConversation, recorded([turn]));
    const waiting = receive(first, ongoing);
    expect(conversationRows(waiting)).toEqual([]);
    const edge = row("later", turn.at, { kind: "user" });
    const tail = receive(waiting, native([edge], "prior"));
    expect(conversationRows(tail)).toEqual([edge]);
    const before = receive(tail, native([withheld]), previousPage(tail));
    expect(conversationRows(before)).toMatchObject([{ text: withheld.text }, edge]);
  });

  it("rejects an exact item hit with conflicting prompt ids", () => {
    const a = { ...turn, turnId: "prompt:a" };
    const b = { ...saved, turnId: "prompt:b" };
    expect(conversationRows(viewOf(recorded([a]), native([b])))).toEqual([b, a]);
  });

  it("keeps an already delivered Reply, its receipt and independent correspondence when a final is withdrawn", () => {
    const reply = {
      ...inbox,
      id: "reply:implicit",
      unread: "implicit",
      finalId: turn.id,
      nativeId: "x",
      startedAt: 100,
    };
    const shown = receive(viewOf(recorded([turn, inbox, reply]), native([saved])), ongoing);
    const hidden = receive(shown, native([withheld]));
    expect(conversationRows(hidden)).toMatchObject([
      { kind: "notice", text: withheld.text },
      inbox,
      reply,
    ]);
    expect(hidden.recorded?.items[0]?.text).not.toBe(text);
  });

  it("pairs repeated answers by matching prompt before time, including an implicit Reply and live completion", () => {
    const a = row("first", 100, { text, turnId: "prompt:1", nativeId: "a" });
    const b = row("second", 200, { text, turnId: "prompt:2", nativeId: "b" });
    const first = row("turn:first", 109, { text, startedAt: 90, turnId: a.turnId! });
    const reply = row("reply:1", 110, {
      text,
      kind: "reply",
      unread: "m",
      startedAt: 90,
      turnId: a.turnId!,
      finalId: first.id,
    });
    const log = native([a, b]);
    const complete = { ...ongoing, items: [row("draft", 212, { text, nativeId: "b" })] };
    const current = receive(viewOf(recorded([first, reply]), log), complete);
    expect(conversationRows(current)).toMatchObject([
      { id: reply.id, at: a.at, unread: "m", aliases: [first.id, a.id] },
      { id: b.id, at: b.at, aliases: ["draft"] },
    ]);
    expect(conversationRows(viewOf(recorded([first]), native([b])))).toEqual([first, b]);
    const missingId = row("turn:other", 215, { text, startedAt: 150 });
    expect(conversationRows(viewOf(recorded([first, missingId]), native([a])))).toMatchObject([
      { id: first.id, aliases: [a.id] },
      missingId,
    ]);
  });
});
