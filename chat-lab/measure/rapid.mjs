import * as NodeFS from "node:fs";
import * as NodeAssert from "node:assert/strict";
import { feed, term, screen } from "./replay.mjs";

const samples = [];
for (const line of NodeFS.readFileSync(process.argv[2], "utf8").trim().split("\n")) {
  const { events } = JSON.parse(line);
  const t = term(114, 31);
  const pressed = [],
    drawn = [];
  let last = 0,
    send,
    finished,
    bytes = 0,
    streamed = 0,
    keystrokes = 0;
  const expected = "0123456789".repeat(6);
  for (const m of events) {
    if (m.event === "type") pressed.push(m.at);
    if (m.event === "send") send = m.at;
    if (m.event === "quit") {
      const page = screen(t);
      NodeAssert.ok(page.at(-2).includes("› " + expected), "Lost typed characters");
      NodeAssert.ok(page.join("\n").includes("Station search 30"), "Lost last section");
      NodeAssert.equal(page.join("\n").match(/Fixture reply 1/g)?.length, 1);
      NodeAssert.equal(drawn.length, 60);
    }
    feed(t, m);
    if (m.bytes) {
      bytes += Buffer.byteLength(m.bytes, "base64");
      const page = screen(t);
      const draft = page.at(-2).match(/› ([0-9]+)/)?.[1] ?? "";
      if (page.some((l) => l.includes("Station search"))) streamed++;
      if (
        send !== undefined &&
        finished === undefined &&
        page.some((l) => l.includes("Fixture reply 1"))
      )
        finished = m.at - send;
      if (draft.length > last) {
        NodeAssert.ok(expected.startsWith(draft));
        keystrokes++;
        for (; last < draft.length; last++) drawn.push(+(m.at - pressed[last]).toFixed(2));
      }
    }
  }
  t.dispose();
  const exit = events.at(-1);
  NodeAssert.equal(exit.status, 0);
  NodeAssert.ok(streamed > 0);
  const sorted = drawn.toSorted((a, b) => a - b);
  const p = (q) => sorted[Math.ceil(q * drawn.length) - 1];
  samples.push({
    keys: drawn.length,
    distinctDrafts: keystrokes,
    p50: p(0.5),
    p95: p(0.95),
    max: p(1),
    finalMarker: +finished.toFixed(2),
    cpu: exit.cpu,
    MiB: exit.MiB,
    KiB: +(bytes / 1024).toFixed(2),
    drawn,
  });
}
if (process.argv.includes("--json")) console.log(JSON.stringify(samples, null, 2));
else console.table(samples.map(({ drawn: _drawn, ...metrics }) => metrics));
