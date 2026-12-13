import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import { term, feed, screen } from "./replay.mjs";
const t = term(100, 60);
const routes = new Set();
const pages = [];
const checkDraft = (s) => {
  NodeAssert.ok(
    s.at(-3).includes("Next draft") && s.at(-2).includes("東京 café"),
    "Lost wide draft",
  );
};
const record = (s) => {
  checkDraft(s);
  const visible = [
    ...s
      .slice(2, -4)
      .join("\n")
      .matchAll(/Route (\d+) matches/g),
  ].map((m) => Number(m[1]));
  NodeAssert.ok(visible.length, "No route in reading viewport");
  for (let i = 1; i < visible.length; i++)
    NodeAssert.equal(
      visible[i] - visible[i - 1],
      expectedStep(visible[i - 1]),
      "Repeated or skipped a visible reply",
    );
  for (const id of visible) routes.add(id);
  pages.push(visible[0]);
};
// Every thousandth record before the last 64 is a compaction marker.
const expectedStep = (n) => ((n + 4) % 1000 === 0 && n + 4 < 99936 ? 8 : 4);
let phase,
  before,
  atRest,
  detached = false,
  snaps = 0;
for (const frame of JSON.parse(NodeFS.readFileSync(process.argv[2], "utf8"))) {
  if (frame.event) {
    const s = screen(t);
    switch (phase) {
      case "reading":
        before = s.slice(2, 12);
        record(s);
        break;
      case "hold":
        atRest = s.slice(2, 12);
        NodeAssert.deepEqual(atRest, before, "Reader moved when the tool completed");
        record(s);
        break;
      case "resize":
        checkDraft(s);
        if (s.length === 60) {
          NodeAssert.deepEqual(
            s.slice(2, 12),
            atRest,
            "Lost the reading anchor across a round-trip resize",
          );
          record(s);
        }
        break;
      case "older":
        record(s);
        if (s[1].includes("Earlier history")) detached = true;
        snaps++;
        break;
      case "tail":
      case "visit":
        checkDraft(s);
        NodeAssert.ok(
          s.some((l) => l.includes("Fixture reply 1")),
          "Missing final at tail",
        );
        NodeAssert.ok(s[0].includes("atlas"), "Wrong Chat");
        break;
      case "back":
      case "leave":
        NodeAssert.ok(
          s[0].includes("Fleet") && s[2].includes("atlas") && s[2].includes("▌"),
          "Lost Fleet selection",
        );
        break;
    }
    phase = frame.event;
    if (phase === "exit") NodeAssert.equal(frame.status, 0);
  }
  feed(t, frame);
}
t.dispose();
const ordered = [...routes].sort((a, b) => a - b);
for (let i = 1; i < ordered.length; i++)
  NodeAssert.equal(
    ordered[i] - ordered[i - 1],
    expectedStep(ordered[i - 1]),
    "Missed a reply between pages",
  );
NodeAssert.ok(ordered.length > 256 && detached, "Never crossed the retained window");
NodeAssert.ok(
  pages.every((a, i) => i === 0 || a <= pages[i - 1]),
  "Scrolled forward on PgUp",
);
console.log(
  JSON.stringify(
    {
      scrolls: snaps,
      oldest: ordered[0],
      newest: ordered.at(-1),
      distinctRoutes: ordered.length,
      detached,
      anchor: before[0],
      traversed: pages,
    },
    null,
    2,
  ),
);
