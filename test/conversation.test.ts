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
