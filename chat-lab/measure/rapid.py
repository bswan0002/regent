"""A sustained burst of small deltas and keystrokes. Run one child at a time."""

import json
import os
import sys
from pathlib import Path
from product import Demo


def exercise(p):
    if not p.wait(5500, b"atlas"):
        raise RuntimeError("Missing Fleet")
    p.wait(200)
    p.key("open", "\r", 340)
    p.key("prompt", "Check every route.", 150)
    p.key("send", "\r", 845)
    for ch in "0123456789" * 6:
        p.key("type", ch, 65)
    p.key("finish", "", 4000)


if __name__ == "__main__":
    checkout = Path(sys.argv[1]).resolve()
    os.chdir(Path(__file__).resolve().parents[2])
    for i in range(int(sys.argv[2]) if len(sys.argv) > 2 else 1):
        d = Demo(checkout, 100000, rapid=True)
        try:
            p = d.pty(114, 31)
            try:
                exercise(p)
            finally:
                print(json.dumps({"events": p.stop()}), flush=True)
            status = d.request("status")
            if status["responses"] != 1 or status["prompts"]["atlas"] != 2:
                raise RuntimeError(status)
        finally:
            d.close()
