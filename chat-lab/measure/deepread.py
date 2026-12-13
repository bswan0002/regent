"""Follow a synthetic turn, read across many native pages and jump back to its final."""

import json
import os
import sys
from pathlib import Path
from product import Demo


def read(p, rows):
    if not p.wait(5500, b"atlas"):
        raise RuntimeError("Missing Fleet")
    p.wait(150)
    p.key("chat", "\r", 380)
    p.key("prompt", "Check the night trains.", 180)
    p.key("send", "\r", 175)
    # Read while the first tool is still running and keep this draft across resizes.
    p.key("edit", "\x1b[200~Next draft\n\u6771\u4eac caf\u00e9\x1b[201~", 130)
    p.key("reading", "\x1b[5~", 235)
    p.key("hold", "", 4900)
    p.size(42, 24, 300)
    p.size(100, 60, 350)
    for _ in range(rows):
        p.key("older", "\x1b[5~", 180)
    p.key("tail", "\x0c", 350)
    p.key("back", "\x1b", 260)
    p.key("visit", "\r", 380)
    p.key("leave", "\x1b", 260)


if __name__ == "__main__":
    checkout = Path(sys.argv[1]).resolve()
    os.chdir(Path(__file__).resolve().parents[2])
    d = Demo(checkout, 100000)
    try:
        p = d.pty(100, 60)
        try:
            read(p, 112)
        finally:
            events = p.stop()
            print(json.dumps(events))
        status = d.request("status")
        if status["prompts"]["atlas"] != 2 or status["responses"] != 1:
            raise RuntimeError(status)
    finally:
        d.close()
