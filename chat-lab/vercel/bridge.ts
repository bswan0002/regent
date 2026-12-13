/** Render the real Regent Inbox projection into tui cells in-process, without a Daemon. */
import { createTestApp, text } from "tui";
import { inboxRows, inboxLines, noDetails } from "../../src/tui/inbox.ts";

const rows = inboxRows({
  attention: [
    {
      id: "question-unanswered:sample",
      kind: "question-unanswered",
      threadId: "synthetic-thread",
      thread: "scratch:atlas",
      summary: "Use the red or blue map?",
      hint: "Answer",
      createdAt: "2026-01-01T00:00:00Z",
      resolvedAt: null,
      resolution: null,
    },
  ],
  showRead: false,
  details: noDetails,
  project: null,
  threads: [],
});
const screen = createTestApp({
  columns: 64,
  rows: 4,
  view(frame) {
    const lines = inboxLines(rows, {
      width: frame.rect.columns,
      now: Date.parse("2026-01-01T00:03:00Z"),
      selected: rows[0].key,
      details: noDetails,
    });
    for (let y = 0; y < lines.length; y++) {
      let x = 0;
      for (const part of lines[y].line) {
        x = text(frame, x, y, part.text, {
          bold: part.bold === true,
          dim: part.role === "muted",
        });
      }
    }
  },
});
if (!screen.find("atlas") || !screen.find("Use the red or blue map?"))
  throw new Error("Inbox projection missing");
screen.resize(23, 4);
if (!screen.find("atlas") || screen.find("Use the red or blue map?"))
  throw new Error("resize failed");
console.log(screen.screen().join("\n"));
