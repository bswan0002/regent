// Compare reconstructed screen contents, not the first write or an application-side timer.
import * as NodeFS from "node:fs";
import { feed, screen, term } from "./replay.mjs";
const results = {};
for (const record of NodeFS.readFileSync(process.argv[2], "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)) {
  const run = JSON.parse(record);
  const group = (results[run.rows] ??= {});
  const note = (key, value) => (group[key] ??= []).push(+value.toFixed(3));
  const t = term(46, 24);
  let key,
    tests,
    typed = "",
    previous,
    bytes = 0;
  for (const m of run.events) {
    if (m.event) {
      if (key && Object.keys(tests).length) {
        process.exitCode = 1;
        console.error(run.rows, run.round, key.event, "missing", Object.keys(tests));
        if (process.env.SHOW) console.error(screen(t).join("\n"));
      }
      key = m;
      tests = {};
      previous = screen(t)[2];
      switch (m.event) {
        case "start":
          tests.cold = (s) =>
            s[0].includes("Fleet") && s[2].includes("atlas") && s[5].includes("scout");
          break;
        case "open":
          tests.shell = (s) =>
            s[0].includes("‹ Fleet") && s[0].includes("atlas") && s.at(-2).includes("›");
          tests.recorded = (s) =>
            s[0].includes("‹ Fleet") && s.some((l) => l.includes("index is ready"));
          tests.native = (s) =>
            s[0].includes("‹ Fleet") && s.some((l) => l.includes("Route " + run.rows + " matches"));
          break;
        case "prompt":
          tests.prompt = (s) => s.at(-2).includes("station checks.");
          break;
        case "send":
          tests.ack = (s) =>
            s.some((l) => l.includes("Sent")) && s.some((l) => l.includes("Write a message"));
          tests.tool = (s) => s.some((l) => l.includes("read") && l.includes("running"));
          tests.stream = (s) => s.some((l) => l.includes("Station search"));
          break;
        case "type":
          typed += "abcdxyz"[typed.length];
          tests.typing = (s) => s.at(-2).includes("› " + typed);
          break;
        case "paste":
          tests.paste = (s) => s.at(-2).includes("東京") && s.at(-3).includes("xyz apple");
          break;
        case "scroll":
          tests.scroll = (s) =>
            s[2] !== previous &&
            s.at(-4).includes("lines") &&
            s.some((l) => l.includes("Route") || l.includes("route"));
          break;
        case "resize":
          tests.resize = (s) =>
            s[0].includes(m.size[0] === 114 ? "orchard / atlas" : "‹ Fleet  atlas") &&
            s.at(-2).includes("東京") &&
            s.at(-1).includes("Esc back") &&
            s.at(-4).includes("lines");
          break;
        case "end":
          tests.end = (s) =>
            !s.at(-4).includes("lines") &&
            s.some(
              (l) =>
                l.includes("Queens") ||
                l.includes("station") ||
                l.includes("normalize") ||
                l.includes("fixture"),
            );
          break;
        case "back":
          tests.escape = (s) =>
            s[0].includes("Fleet") && s[2].includes("atlas") && s[5].includes("scout");
          break;
        case "reopen":
          tests.reopen = (s) =>
            s[0].includes("‹ Fleet") &&
            s.at(-2).includes("東京") &&
            s.some((l) => l.includes("Queens") || l.includes("station") || l.includes("normalize"));
          break;
        case "inbox":
          tests.inbox = (s) => s[0].includes("Inbox") && s[3].includes("editor");
          break;
        case "approval":
          tests.approval = (s) =>
            s[0].includes("‹ Inbox") &&
            s[0].includes("editor") &&
            s.some((l) => l.includes("Review Write")) &&
            s.some((l) => l.includes("docs/stations.md"));
          break;
        case "escape":
          tests.restore = (s) => s[3].includes("editor") && s[3].includes("▌");
          break;
        case "exit":
          note("cpuMs", m.cpu);
          note("maxMiB", m.MiB);
          note("KiB", bytes / 1024);
          break;
      }
    }
    feed(t, m);
    if (m.bytes) {
      bytes += Buffer.byteLength(m.bytes, "base64");
      if (Object.keys(tests).length) {
        const s = screen(t);
        for (const [k, test] of Object.entries(tests))
          if (test(s)) {
            note(k, m.at - key.at);
            delete tests[k];
          }
      }
    }
  }
  t.dispose();
}
if (process.argv.includes("--json")) console.log(JSON.stringify(results, null, 2));
else
  for (const [rows, entries] of Object.entries(results)) {
    console.log(rows, "n p50 p95 max");
    for (const [key, values] of Object.entries(entries)) {
      values.sort((a, b) => a - b);
      console.log(
        key,
        values.length,
        ...[0.5, 0.95, 1].map((p) => values[Math.ceil(p * values.length) - 1].toFixed(2)),
      );
    }
  }
