import { describe, expect, it } from "@effect/vitest";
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
