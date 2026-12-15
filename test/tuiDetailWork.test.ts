/**
 * The pane's search for a form that fits, measured in wraps rather than time: a Thread whose Inbox
 * holds many items used to be wrapped once per item count tried, so every render of a tall Needs
 * You grew with the square of its items and held up the frame that leaves Chat.
 */
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type * as Line from "../src/tui/line.ts";
import { paneLines } from "../src/tui/detail.ts";
import type { ThreadRow } from "../src/tui/fleetModel.ts";
import { item, NOW, thread } from "./tuiSample.ts";

const wraps = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/tui/line.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof Line>();
  return {
    ...actual,
    wrapLine: (...args: Parameters<typeof actual.wrapLine>) => {
      wraps.count++;
      return actual.wrapLine(...args);
    },
  };
});

const busy = thread("busy", { branch: "regent/busy", request: { text: "Do it", minutes: 3 } });
const row: ThreadRow = { kind: "thread", thread: busy, depth: 0, children: 0, collapsed: false };

/** The wraps one pane takes with `count` open items, at a height that keeps about half of them. */
const wrapsFor = (count: number) => {
  const attention = Array.from({ length: count }, (_, at) => ({
    ...item(busy, `Message ${at} with a summary long enough to wrap in the pane`, "Answer it."),
    id: `item-${at}`,
  }));
  wraps.count = 0;
  const lines = paneLines(row, { now: NOW, attention }, 52, Math.ceil(count / 2) + 8);
  expect(
    lines
      .at(-1)
      ?.map((part) => part.text)
      .join(""),
  ).toMatch(/^ \+\d+ more$/);
  return wraps.count;
};

describe("the pane's form search", () => {
  it("wraps in proportion to the items, not their square", () => {
    const small = wrapsFor(100);
    const large = wrapsFor(400);
    // Four times the items: linear work grows about fourfold, the old search's about sixteenfold.
    expect(large / small).toBeLessThan(5);
    expect(large).toBeLessThan(400 * 8);
  });
});
