"""Real Regent in a PTY, backed exclusively by the synthetic daemon from ../demo."""

import json
import os
import sys
import subprocess
from pathlib import Path
from ptyrun import Session, runtime


class Demo:
    def __init__(self, product, rows, rapid=False):
        self.process = subprocess.Popen(
            [
                runtime("node"),
                "chat-lab/demo/main.mjs",
                str(product),
                "--serve",
                *(["--rapid"] if rapid else []),
                "--rows",
                str(rows),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.ready = json.loads(self.process.stdout.readline())
        assert self.ready["event"] == "ready"

    def request(self, action):
        self.process.stdin.write(action + "\n")
        self.process.stdin.flush()
        return json.loads(self.process.stdout.readline())

    def pty(self, w, h):
        cwd = os.getcwd()
        try:
            os.chdir(self.ready["cwd"])
            return Session(self.ready["argv"], self.ready["env"], w, h)
        finally:
            os.chdir(cwd)

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=12)
        assert not os.path.exists(self.ready["env"]["HOME"])


def exercise(p, d):
    if not p.wait(5500, b"atlas"):
        raise RuntimeError("Fleet missing: " + repr(p.output[-600:]))
    p.wait(250)
    p.key("open", "\r", 420)
    p.key("type", "Review", 130)
    p.key("paste", "\x1b[200~ this\ncafé 東京 ✦\x1b[201~", 150)
    p.key("left", "\x1b[D", 110)
    p.key("first-page", "\x1b[5~", 150)
    p.key("scroll", "\x1b[5~", 180)
    p.size(114, 31, 300)
    p.key("end", "\x0c", 175)
    p.key("send", "\r", 260)
    p.wait(300)
    p.key("stream", "Ne", 650)
    p.key("more", "xt", 200)
    p.size(40, 23, 300)
    p.key("settle", "", 4600)
    p.key("back", "\x1b", 250)
    p.key("reopen", "\r", 260)
    p.key("again", "\x1b", 220)
    p.key("inbox", "i", 280)
    p.key("approval", "\r", 340)
    p.key("choice", "y", 185)
    p.key("answer", "\r", 280)
    print("after approval", d.request("status"), file=sys.stderr)
    p.key("inbox-question", "\x1b", 220)
    p.key("question", "\r", 370)
    p.key("draft", "\x1b[200~Closest first.\x1b[201~", 180)
    p.key("respond", "\r", 260)
    print("after answer", d.request("status"), file=sys.stderr)
    p.key("inbox-unread", "\x1b", 200)
    p.key("message", "\r", 400)
    p.key("inbox-done", "\x1b", 300)
    print("after receipt", d.request("status"), file=sys.stderr)


if __name__ == "__main__":
    product = Path(sys.argv[1]).resolve()
    os.chdir(Path(__file__).resolve().parents[2])
    rows = int(os.getenv("ROWS", "10000"))
    for i in range(int(os.getenv("RUNS", "1"))):
        d = Demo(product, rows)
        try:
            p = d.pty(46, 24)
            try:
                exercise(p, d)
            finally:
                events = p.stop()
                print(
                    json.dumps(dict(name="product", rows=rows, round=i, events=events)),
                    flush=True,
                )
        finally:
            d.close()
