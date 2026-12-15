#!/usr/bin/env node
/**
 * raw.jsonl from run.ts → Markdown: per phase, visit latency (p50/p95/max, first vs last 20%) and
 * memory across the run, as found and after a forced GC, with the growth per 100 visits over the
 * second half, where a plateau shows as ~0.
 *
 * Usage: node bench/tui-memory/report.ts <dir with raw.jsonl>
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: report.ts <dir>");
  process.exit(2);
}
const rows = NodeFS.readFileSync(NodePath.join(dir, "raw.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const q = (xs: ReadonlyArray<number>, p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : NaN;
};
const r1 = (x: number) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : "–");
/** Least-squares slope of y over x. */
const slope = (pts: ReadonlyArray<readonly [number, number]>) => {
  const n = pts.length;
  if (n < 2) return NaN;
  const mx = pts.reduce((a, [x]) => a + x, 0) / n;
  const my = pts.reduce((a, [, y]) => a + y, 0) / n;
  const num = pts.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0);
  const den = pts.reduce((a, [x]) => a + (x - mx) ** 2, 0);
  return num / den;
};

const out: Array<string> = [];
const meta = rows.find((r) => r.kind === "meta");
const fixture = rows.find((r) => r.kind === "fixture");
out.push("# TUI memory and Chat latency (#929)", "");
out.push("```json", JSON.stringify(meta), JSON.stringify(fixture ?? {}), "```", "");
const phases = [...new Set(rows.filter((r) => r.kind === "visit").map((r) => r.phase))];

out.push("## Visit latency, ms (warmups excluded)", "");
out.push(
  "| phase | n | failed | open p50 | open p95 | open max | open first/last 20% | leave p50 | leave p95 | page back ×8 p50 |",
);
out.push("|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|");
for (const phase of phases) {
  const v = rows.filter((r) => r.kind === "visit" && r.phase === phase && !r.warmup);
  const ok = v.filter((r) => r.ok);
  const open = ok.map((r) => r.open_ms);
  const k = Math.max(1, Math.floor(ok.length / 5));
  const first = q(open.slice(0, k), 0.5);
  const last = q(open.slice(-k), 0.5);
  const paged = ok.map((r) => r.paged_ms).filter((x) => x !== undefined);
  out.push(
    `| ${phase} | ${v.length} | ${v.length - ok.length} | ${r1(q(open, 0.5))} | ${r1(q(open, 0.95))} | ${r1(Math.max(...open))} | ${r1(first)} / ${r1(last)} (${r1(last / first)}×) | ${r1(
      q(
        ok.map((r) => r.leave_ms),
        0.5,
      ),
    )} | ${r1(
      q(
        ok.map((r) => r.leave_ms),
        0.95,
      ),
    )} | ${paged.length ? r1(q(paged, 0.5)) : "–"} |`,
  );
}
out.push("");

const v = (x: unknown) => (x === undefined ? "–" : String(x));
out.push(
  meta?.passive
    ? "## Memory as found (no forced GC), MiB"
    : "## Memory as found, then after two forced GCs, MiB",
  "",
  "Visit -N is before the warmup visits; visit 0 is after them.",
  "",
);
out.push(
  "| phase | visit | heap as found | RSS as found | heap retained | heap total | external | RSS after GC | TUI CPU s |",
  "|---|--:|--:|--:|--:|--:|--:|--:|--:|",
);
for (const phase of phases) {
  for (const m of rows.filter((r) => r.kind === "memory" && r.phase === phase))
    out.push(
      `| ${phase} | ${m.visit} | ${v(m.heap_used_before_gc_mib)} | ${v(m.rss_before_gc_mib)} | ${v(m.heap_used_mib)} | ${v(m.heap_total_mib)} | ${v(m.external_mib)} | ${v(m.rss_mib)} | ${r1(m.cpu_ms / 1000)} |`,
    );
}
out.push("");
out.push("## Growth per 100 visits over the second half (least squares), MiB", "");
out.push("| phase | heap retained | RSS after GC | RSS as found |", "|---|--:|--:|--:|");
for (const phase of phases) {
  const m = rows.filter((r) => r.kind === "memory" && r.phase === phase);
  const end = m.at(-1)?.visit ?? 0;
  const late = m.filter((r) => r.visit >= end / 2);
  const per = (key: string) =>
    late.every((r) => r[key] !== undefined)
      ? r1(slope(late.map((r) => [r.visit, r[key]] as const)) * 100)
      : "–";
  out.push(
    `| ${phase} | ${per("heap_used_mib")} | ${per("rss_mib")} | ${per("rss_before_gc_mib")} |`,
  );
}
console.log(out.join("\n"));
