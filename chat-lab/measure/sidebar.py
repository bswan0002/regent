"""Exercise OSC 52 output and decisions without a display or a desktop clipboard."""

import json
import os
import sys
from pathlib import Path
from product import Demo


def exercise(p, d):
    if not p.wait(5500, b"atlas"):
        raise RuntimeError("Missing Fleet")
    p.wait(200)
    p.key("open", "\r", 400)
    p.key("prompt", "Show code.", 175)
    p.key("answer", "\r", 5400)
    p.key("selection", "\x1b[<0;2;9M\x1b[<32;34;12M\x1b[<0;34;12m", 220)
    p.key("clipboard", "\x07", 200)
    p.key("draft", "\x1b[200~Station\n東京\x1b[201~", 180)
    p.key("scroll", "\x1b[5~", 280)
    p.key("reader", "\x1b[5~", 280)
    p.size(34, 16, 260)
    p.key("before", "", 200)
    p.key("keys", "\x0f", 200)
    p.key("keysEnd", "\x1b[6~", 240)
    p.key("after", "\x0f", 240)
    p.key("back", "\x1b", 240)
    p.key("inbox", "i", 280)
    p.size(28, 11, 260)
    p.key("review", "\r", 400)
    p.key("choose", "Y", 220)
    p.key("cancel", "n", 210)
    p.key("earlier", "\x1b[5~", 220)
    p.key("latest", "\x0c", 240)
    p.key("once", "y", 220)
    d.request("withdraw")
    p.key("closed", "", 440)
    p.key("refuse", "\r", 220)
    p.key("return", "\x1b", 280)
    p.size(34, 16, 260)
    p.key("question", "\r", 360)
    p.key("answerDraft", "Closest first.", 150)
    p.key("switch", "\t", 220)
    p.key("otherDraft", "Unsent words", 180)
    p.key("restore", "\t", 260)
    p.key("answered", "\r", 620)
    status = d.request("status")
    if (
        status["approvals"]
        or status["responses"] != 2
        or status["prompts"] != {"atlas": 2, "brief": 2, "editor": 1, "scout": 1}
        or "question" in status["attention"]
    ):
        raise RuntimeError(status)


if __name__ == "__main__":
    checkout = Path(sys.argv[1]).resolve()
    os.chdir(Path(__file__).resolve().parents[2])
    d = Demo(checkout, 10000)
    try:
        p = d.pty(36, 20)
        try:
            exercise(p, d)
        finally:
            print(json.dumps({"events": p.stop()}))
    finally:
        d.close()
