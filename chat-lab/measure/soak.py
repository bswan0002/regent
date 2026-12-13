"""A sustained visit, alternating widths and composing during every simulated reply.

Prints events on stdout, milestones on stderr. No recordings of actual sessions.
"""

import json
import os
import subprocess
import sys
from pathlib import Path
from product import Demo
from ptyrun import ms


def sample(pid):
    # Only inspect our own child's resident size, never another TUI or process list.
    try:
        return round(
            int(
                subprocess.check_output(
                    ["ps", "-o", "rss=", "-p", str(pid)], text=True
                ).strip()
            )
            / 1024,
            2,
        )
    except (subprocess.SubprocessError, ValueError):
        return None


def soak(p, d, turns, seconds):
    if not p.wait(5500, b"atlas"):
        raise RuntimeError("Missing Fleet")
    p.wait(200)
    p.key("open", "\r", 320)
    started = ms()
    for i in range(1, turns + 1):
        p.key("compose", f"\x1b[200~Review {i:03d}.\n東京 café\x1b[201~", 250)
        p.key("send", "\r", 980)
        for ch in "next":
            p.key("type", ch, 95)
        p.key("history", "\x1b[5~", 175)
        p.key("wheel", "\x1b[<64;12;8M", 200)
        p.size(114, 31, 300)
        p.size(42, 22, 300)
        p.key("latest", "\x0c", 2800)
        if i % 5 == 0:
            p.key("back", "\x1b", 275)
            p.key("return", "\r", 320)
        p.key("edited", "\x15", 175)
        p.wait(max(0, started + i * seconds * 1000 - ms()))
        status = d.request("status")
        if (
            status["prompts"]["atlas"] != i + 1
            or status["responses"] != i
            or status["approvals"]
        ):
            raise RuntimeError((i, status))
        marker = dict(
            event="checkpoint",
            turn=i,
            seconds=round((ms() - started) / 1000, 2),
            uiMiB=sample(p.pid),
            fixtureMiB=sample(d.process.pid),
            sent=status["responses"],
        )
        print(json.dumps(marker), file=sys.stderr, flush=True)
        print(json.dumps([*p.events, marker]), flush=True)
        p.events = []
        p.output = b""


if __name__ == "__main__":
    checkout = Path(sys.argv[1]).resolve()
    os.chdir(Path(__file__).resolve().parents[2])
    turns = int(sys.argv[2]) if len(sys.argv) > 2 else 60
    seconds = float(sys.argv[3]) if len(sys.argv) > 3 else 30
    d = Demo(checkout, 100000)
    try:
        p = d.pty(42, 22)
        try:
            soak(p, d, turns, seconds)
        finally:
            print(json.dumps(p.stop()))
    finally:
        d.close()
