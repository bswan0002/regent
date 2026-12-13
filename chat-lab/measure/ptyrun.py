"""Serial, synthetic PTYs. JSONL capture. Children terminated only by the PID of our own fork."""

import base64
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path


def runtime(exe):
    return subprocess.check_output(
        [exe, "-p", "process.execPath"], text=True, timeout=12
    ).strip()


def set_size(fd, w, h):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", h, w, 0, 0))


def ms():
    return time.monotonic_ns() / 1e6


class Session:
    def __init__(self, command, env, w=48, h=22):
        self.events = []
        self.output = b""
        self.start = ms()
        pid, fd = pty.fork()
        if not pid:
            set_size(1, w, h)
            os.execve(command[0], command, env)
        self.pid, self.fd = pid, fd
        self.events.append({"at": 0, "event": "start", "size": [w, h]})

    def wait(self, delay, expect=None):
        end = ms() + delay
        start = len(self.output)
        while ms() < end:
            if not select.select([self.fd], [], [], max(0, (end - ms()) / 1000))[0]:
                break
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                break
            if not data:
                break
            self.events.append(
                {
                    "at": round(ms() - self.start, 3),
                    "bytes": base64.b64encode(data).decode(),
                }
            )
            self.output += data
            if expect and expect in self.output[start:]:
                return True
        return not expect

    def key(self, event, key, delay=87):
        self.events.append({"at": round(ms() - self.start, 3), "event": event})
        os.write(self.fd, key.encode())
        self.wait(delay)

    def size(self, w, h, delay=170):
        self.events.append(
            {"at": round(ms() - self.start, 3), "event": "resize", "size": [w, h]}
        )
        set_size(self.fd, w, h)
        self.wait(delay)

    def stop(self):
        self.key("quit", "\x03", 500)
        closed, status, stats = os.wait4(self.pid, os.WNOHANG)
        if not closed:
            os.kill(self.pid, signal.SIGTERM)
            self.wait(350)
            closed, status, stats = os.wait4(self.pid, os.WNOHANG)
            if not closed:
                os.kill(self.pid, signal.SIGKILL)
                closed, status, stats = os.wait4(self.pid, 0)
        os.close(self.fd)
        self.events.append(
            {
                "event": "exit",
                "at": round(ms() - self.start, 3),
                "status": status,
                "cpu": round((stats.ru_utime + stats.ru_stime) * 1000, 2),
                "MiB": round(
                    stats.ru_maxrss
                    / (1024 * 1024 if sys.platform == "darwin" else 1024),
                    2,
                ),
            }
        )
        return self.events


def drive(p):
    if not p.wait(4000, b"compiler"):
        print("No Fleet record:", repr(p.output[-650:]), file=sys.stderr)
        return
    p.wait(120)
    p.key("inbox", "i", 115)
    p.key("select", "\x1b[B")
    p.key("open", "\r", 143)
    for ch in "abcdxyz":
        p.key("type", ch, 71)
    p.key("paste", "\x1b[200~ apple\ncafé 東京\x1b[201~", 121)
    for key in ["\x1b[5~", "\x1b[5~", "\x1b[6~", "\x1b[6~"]:
        p.key("scroll", key, 120)
    p.size(114, 31)
    p.size(42, 20)
    p.key("send", "\r", 120)
    p.key("back", "\x1b", 175)
    p.key("reopen", "\r", 135)
    p.key("back", "\x1b", 175)
    p.key("fleet", "\x1b", 170)


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parents[2])
    node = runtime("node")
    runs = {
        "ink": [node, "chat-lab/ink/main.mjs"],
        "pi": [node, "chat-lab/pi/main.mjs"],
        "vercel": [node, "chat-lab/vercel/app.ts"],
    }
    selected = sys.argv[2:] or ["ink", "pi", "vercel", "opentui"]
    if "opentui" in selected:
        runs["opentui"] = [
            os.environ.get("LAB_BUN") or runtime("bun"),
            "chat-lab/opentui/main.mjs",
        ]
    if "opentui-node" in selected:
        runs["opentui-node"] = [
            os.environ["LAB_NODE26"],
            "--experimental-ffi",
            "chat-lab/opentui/main.mjs",
        ]
    if "vercel-native" in selected:
        runs["vercel-native"] = [os.environ["LAB_VERCEL_BIN"]]
    for i in range(int(sys.argv[1])):
        for name in selected[i % len(selected) :] + selected[: i % len(selected)]:
            for rows in os.getenv("SIZES", "10000").split(","):
                env = dict(
                    PATH=os.environ["PATH"],
                    TERM="xterm-256color",
                    LANG="en_US.UTF-8",
                    COLORTERM="truecolor",
                    LAB_ROWS=rows,
                )
                p = Session(runs[name], env)
                try:
                    drive(p)
                finally:
                    events = p.stop()
                print(
                    json.dumps(dict(name=name, rows=int(rows), round=i, events=events)),
                    flush=True,
                )
