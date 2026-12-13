"""Serial first-open / stream exercise. Fixture setup is outside UI timing."""

from product import Demo
from pathlib import Path
import sys
import os
import json


def measure(p):
    if not p.wait(5500, b"atlas"):
        raise RuntimeError("Missing Fleet")
    p.wait(135)
    p.key("open", "\r", 275)
    p.key("prompt", "\x1b[200~Run the station checks.\x1b[201~", 120)
    p.key("send", "\r", 840)
    for c in "abcdxyz":
        p.key("type", c, 79)
    p.key("paste", "\x1b[200~ apple\ncafé 東京\x1b[201~", 160)
    for i in range(4):
        p.key("scroll", "\x1b[5~", 155)
    p.size(114, 31, 260)
    p.size(42, 20, 240)
    p.key("end", "\x0c", 195)
    p.key("back", "\x1b", 235)
    p.key("reopen", "\r", 225)
    p.key("back", "\x1b", 240)
    p.key("inbox", "i", 200)
    p.key("approval", "\r", 250)
    p.key("escape", "\x1b", 235)


if __name__ == "__main__":
    product = Path(sys.argv[1]).resolve()
    os.chdir(Path(__file__).resolve().parents[2])
    for i in range(int(sys.argv[2])):
        sizes = list(map(int, os.getenv("SIZES", "10000,100000").split(",")))
        for rows in sizes[::-1] if i % 2 else sizes:
            d = Demo(product, rows)
            try:
                p = d.pty(46, 24)
                try:
                    measure(p)
                finally:
                    events = p.stop()
                    print(
                        json.dumps(
                            dict(name="product", rows=rows, round=i, events=events)
                        ),
                        flush=True,
                    )
            finally:
                d.close()
