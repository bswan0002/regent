#!/usr/bin/env node
/**
 * Summarises a run.ts raw.jsonl: one Markdown table per workload, and a progressive-slowdown
 * table (median of the first 20% of measured reps against the last 20%).
 * Usage: node bench/rex-hooks/report.ts RESULTS_DIR > report.md
 */
// @effect-diagnostics nodeBuiltinImport:off -- A standalone benchmark script, no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const dir = process.argv[2]!;
const rows = NodeFS.readFileSync(NodePath.join(dir, "raw.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const pct = (xs: Array<number>, p: number) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0) return NaN;
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  return s[lo]! + (s[Math.ceil(i)]! - s[lo]!) * (i - lo);
};
const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "–");
const sum = (xs: Array<number>) => xs.filter(Number.isFinite).reduce((a, b) => a + b, 0);

const samples = rows.filter((r) => r.kind === "sample" && !r.warmup);
const groups = new Map<string, Array<any>>();
for (const s of samples) {
  const k = `${s.w}\u0000${s.case}\u0000${s.variant}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k)!.push(s);
}

const out: Array<string> = [];
const env = rows.find((r) => r.kind === "meta" && r.what === "environment");
out.push(`## Environment\n`);
out.push("```json\n" + JSON.stringify(env, null, 1) + "\n```\n");

const metric = (g: Array<any>) => (g[0].observed_ms !== undefined ? "observed_ms" : "wall_ms");
const table = (w: string, title: string) => {
  const keys = [...groups.keys()].filter((k) => k.startsWith(`${w}\u0000`));
  if (keys.length === 0) return;
  out.push(`## ${title}\n`);
  out.push(
    "Times in ms. *done* is trigger to observed completion (Regent state and Rex panes where the case has them, else process exit). *exit* is the triggering process's own exit. CPU is the trigger's process tree (rusage of reaped descendants); *hook CPU* is what the Daemon-run hooks and layouts used, measured by the same wrapper.\n",
  );
  out.push(
    "| case | variant | n | done p50 | p95 | max | exit p50 | CPU p50 | CPU total | hook CPU p50 | daemon CPU p50 | peak RSS MiB | failures |",
  );
  out.push("|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|");
  for (const k of keys) {
    const g = groups.get(k)!;
    const [, c, v] = k.split("\u0000");
    const m = metric(g);
    const done = g.map((s) => s[m]);
    const exit = g.map((s) => s.cli_exit_ms ?? (m === "observed_ms" ? s.wall_ms : NaN));
    const cpu = g.map((s) => s.cpu_ms);
    const fails = g.filter((s) => s.ok === false || (s.code !== undefined && s.code !== 0)).length;
    out.push(
      `| ${c} | ${v} | ${g.length} | ${f(pct(done, 0.5))} | ${f(pct(done, 0.95))} | ${f(pct(done, 1))} | ${f(pct(exit, 0.5))} | ${f(pct(cpu, 0.5))} | ${f(sum(cpu), 0)} | ${f(
        pct(
          g.map((s) => s.hook_cpu_ms),
          0.5,
        ),
      )} | ${f(
        pct(
          g.map((s) => s.daemon_cpu_ms),
          0.5,
        ),
        0,
      )} | ${f(Math.max(0, ...g.map((s) => s.maxrss_kb ?? 0)) / 1024)} | ${fails} |`,
    );
  }
  out.push("");
};
table("w1", "W1: startup and hook replay");
table("w2", "W2: creates");
table("w3", "W3: chat, layouts, attach/detach, TUI");
table("w4", "W4: worker/reviewer pairs (follow-parent hook)");

out.push("## Subprocess launches per hook run (exec count, counting shims)\n");
out.push("| case | execs |\n|---|---|");
for (const r of rows.filter((r) => r.kind === "count"))
  out.push(
    `| ${r.case} | ${
      Object.entries(r.execs)
        .map(([k, n]) => `${k}×${n}`)
        .join(", ") || "none"
    } |`,
  );
out.push("");

out.push("## Progressive slowdown: median of first 20% vs last 20% of measured reps\n");
out.push(
  "| case | variant | n | first 20% p50 | last 20% p50 | ratio |\n|---|---|--:|--:|--:|--:|",
);
for (const [k, g] of groups) {
  if (g.length < 10) continue;
  const [, c, v] = k.split("\u0000");
  const m = metric(g);
  const ordered = [...g].sort((a, b) => a.rep - b.rep);
  const n = Math.max(1, Math.floor(ordered.length * 0.2));
  const first = pct(
    ordered.slice(0, n).map((s) => s[m]),
    0.5,
  );
  const last = pct(
    ordered.slice(-n).map((s) => s[m]),
    0.5,
  );
  out.push(`| ${c} | ${v} | ${g.length} | ${f(first)} | ${f(last)} | ${f(last / first, 2)} |`);
}
out.push("");

out.push("## Daemon, Rex server and TUI accounting per segment\n");
out.push(
  "| segment | wall s | daemon CPU ms | daemon RSS MiB start→end | Rex server CPU ms (shared server) | Daemon-run hook runs | their CPU ms |\n|---|--:|--:|--:|--:|--:|--:|",
);
for (const r of rows.filter((r) => r.kind === "segment"))
  out.push(
    `| ${r.segment} | ${f(r.wall_ms / 1000)} | ${r.daemon_cpu_ms} | ${f(r.daemon_rss_kb_start / 1024, 0)}→${f(r.daemon_rss_kb_end / 1024, 0)} | ${r.rex_server_cpu_ms} | ${r.daemon_hook_runs} | ${f(r.daemon_hook_cpu_ms, 0)} |`,
  );
out.push("");
for (const r of rows.filter((r) => r.kind === "meta" && r.what !== "environment"))
  out.push(`- ${JSON.stringify(r)}`);
for (const r of rows.filter((r) => r.kind === "error")) out.push(`- ERROR ${JSON.stringify(r)}`);
const left = NodePath.join(dir, "leftovers.json");
if (NodeFS.existsSync(left))
  out.push(`- leftovers: ${NodeFS.readFileSync(left, "utf8").replace(/\s+/g, " ")}`);
console.log(out.join("\n"));
