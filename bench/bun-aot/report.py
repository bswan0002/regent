"""python3 bench/bun-aot/report.py <run.json> [<run.json> ...]: a Markdown table of medians, with each
variant's change from the first and its interquartile range. Runs of the same variants are pooled."""
import json, statistics as st, sys

LABELS = [
    ("CLI, against a running Daemon with 40 Threads (ms)", [
        ("cli_version_ms", "`--version`, wall"), ("cli_version_cpu_ms", "`--version`, CPU"),
        ("cli_list_ms", "`list --json`, wall"), ("cli_list_cpu_ms", "`list --json`, CPU"),
        ("cli_show_ms", "`show --json`, wall"), ("cli_show_cpu_ms", "`show --json`, CPU"),
        ("cli_rename_ms", "`rename`, wall"), ("cli_rename_cpu_ms", "`rename`, CPU")]),
    ("Starting (ms)", [
        ("daemon_ready_ms", "Daemon, spawn to first connection"), ("daemon_ready_cpu_ms", "the same, CPU"),
        ("cli_cold_start_ms", "`daemon status` with no Daemon running"),
        ("tui_first_frame_ms", "TUI, spawn to first frame"),
        ("adapter_ready_ms", "Codex Adapter, spawn to `tools/list`")]),
    ("Steady state", [
        ("daemon_read_per_s", "Daemon reads a second"), ("daemon_read_p50_ms", "read p50, ms"),
        ("daemon_read_p99_ms", "read p99, ms"), ("daemon_write_per_s", "Daemon commits a second"),
        ("daemon_write_p50_ms", "commit p50, ms"), ("daemon_write_p99_ms", "commit p99, ms"),
        ("daemon_idle_cpu_pct", "Daemon idle CPU, %"),
        ("tui_cpu_ms", "TUI CPU to 1.5 s after its first frame, ms"),
        ("tui_60_keys_cpu_ms", "TUI CPU for 60 key presses, ms"),
        ("tui_60_keys_drawn_KB", "the same, drawn, KB")]),
    ("Memory, physical footprint (MB)", [
        ("daemon_idle_MB", "Daemon, 2 s after start"), ("daemon_loaded_MB", "Daemon, after the load"),
        ("tui_MB", "TUI"), ("adapter_MB", "Codex Adapter"),
        ("cli_list_maxrss_MB", "`list`, peak RSS")]),
    ("Size (MB)", [("install_MB", "installed package")]),
]

pooled = {}
for path in sys.argv[1:]:
    for name, metrics in json.load(open(path))["variants"].items():
        for key, values in metrics.items():
            pooled.setdefault(name, {}).setdefault(key, []).extend(values)
names = list(pooled)


def cell(values, base):
    middle = st.median(values)
    text = f"{middle:.2f}" if middle < 10 else f"{middle:.1f}" if middle < 100 else f"{middle:.0f}"
    if len(values) > 3:
        low, _, high = st.quantiles(values, n=4)
        digits = 2 if middle < 10 else 0
        text += f" [{low:.{digits}f}–{high:.{digits}f}]"
    if base is not None and base > 0.5:
        text += f" ({(middle / base - 1) * 100:+.0f}%)"
    return text


for title, rows in LABELS:
    print(f"\n**{title}**\n\n| | {' | '.join(names)} |\n|---|{'---:|' * len(names)}")
    for key, label in rows:
        base = st.median(pooled[names[0]][key])
        cells = [cell(pooled[n][key], None if i == 0 else base) for i, n in enumerate(names)]
        print(f"| {label} (n={len(pooled[names[0]][key])}) | {' | '.join(cells)} |")
