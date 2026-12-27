"""Drive the built terminal client through a private PTY. No login shell."""
import codecs
import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import termios
import time
import unicodedata

# Reconstruct the subset of VT operations emitted by terminal.Screen. Testing
# the visible page catches stale details and actions on clipped selections.
escape = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|[()][0-9A-Za-z]|[@-OQ-Z\\^_])")


class Tui:
    def __init__(self, *args, cols=104, rows=24, cwd=None, variables=None, executable=None, **env):
        self.master, self.slave = pty.openpty()
        self.resize(cols, rows)
        self.original = termios.tcgetattr(self.slave)
        self.app = subprocess.Popen([executable or os.environ["R"], "tui", *args], stdin=self.slave, stdout=self.slave,
                                    stderr=self.slave, cwd=cwd, env=dict(os.environ if variables is None else variables, **env))
        self.decode = codecs.getincrementaldecoder("utf8")("replace")
        self.partial = ""
        self.raw = b""

    def resize(self, cols, rows):
        self.w, self.h = cols, rows
        self.x = self.y = 0
        self.top, self.bottom = 0, rows
        self.clear()
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        if hasattr(self,"app"):
            self.app.send_signal(signal.SIGWINCH)

    def clear(self):
        self.cells = [[" "] * self.w for _ in range(self.h)]

    def parse(self, data):
        self.raw = (self.raw + data)[-1000000:]
        text = self.partial + self.decode.decode(data)
        self.partial = ""
        i = 0
        while i < len(text):
            ch = text[i]
            if ch == "\x1b":
                seq = escape.match(text, i)
                if not seq:
                    self.partial = text[i:]
                    break
                i = seq.end()
                s = seq[0]
                if not s.startswith("\x1b[") or not re.fullmatch(r"[0-9;]*", s[2:-1]):
                    continue
                op = s[-1]
                p = [int(n or 0) for n in s[2:-1].split(";")]
                a = p[0] or 1
                if op == "r":
                    self.top, self.bottom = a - 1, p[1] if len(p) == 2 else self.h
                    self.x = self.y = 0
                elif op in "ST":
                    for _ in range(a):
                        self.cells.pop(self.top if op == "S" else self.bottom - 1)
                        self.cells.insert(self.bottom - 1 if op == "S" else self.top, [" "] * self.w)
                elif op in "Hf":
                    self.y, self.x = a-1, (p[1] or 1)-1 if len(p) > 1 else 0
                elif op == "d":
                    self.y = a-1
                elif op == "G":
                    self.x = a-1
                elif op in "AB":
                    self.y += a if op == "B" else -a
                elif op in "CD":
                    self.x += a if op == "C" else -a
                elif op == "J" and p[0] == 2:
                    self.clear()
                elif op in "KX" and 0 <= self.y < self.h:
                    for x in range(max(0, self.x), min(self.w, self.x+a) if op == "X" else self.w):
                        self.cells[self.y][x] = " "
                continue
            i += 1
            if ch == "\r":
                self.x = 0
            elif ch == "\n":
                self.y += 1
            elif ch == "\b":
                self.x = max(0, self.x-1)
            elif ch >= " " and not unicodedata.combining(ch):
                if 0 <= self.x < self.w and 0 <= self.y < self.h:
                    self.cells[self.y][self.x] = ch
                self.x += 2 if unicodedata.east_asian_width(ch) in "WF" else 1

    @property
    def lines(self):
        return ["".join(row).rstrip() for row in self.cells]

    @property
    def text(self):
        return "\n".join(self.lines)

    def at(self, word):
        """The column and row where the page first shows a text."""
        return next((line.index(word), y) for y,line in enumerate(self.lines) if word in line)

    def edges(self):
        """The left, top, right and bottom of the dialog or menu over the page."""
        for y,line in enumerate(self.lines):
            found = re.search(r"╭[^╭]*─╮|\+-[^+]*-\+", line)
            if found:
                x, end = found.start(), found.end()-1
                bottom = next((b for b in range(y+1,self.h) if self.cells[b][x] in "╰+"), None)
                if bottom:
                    return x, y, end, bottom
        return None

    def box(self):
        """What the dialog or menu over the page shows, without its border. Empty when none is open."""
        if not self.edges():
            return []
        x, y, end, bottom = self.edges()
        return ["".join(row[x+2:end-1]).rstrip() for row in self.cells[y+1:bottom]]

    def pump(self, wait=.05):
        if select.select([self.master], [], [], wait)[0]:
            try:
                self.parse(os.read(self.master, 65536))
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise

    def check(self, predicate, timeout=5):
        end = time.monotonic()+timeout
        while time.monotonic() < end:
            self.pump(.08)
            if predicate(self):
                return
            if self.app.poll() is not None:
                break
        raise AssertionError((self.app.poll(), self.text, self.raw[-320:]))

    def expect(self, word, timeout=5):
        try:
            self.check(lambda t: word in t.text, timeout)
        except AssertionError as error:
            raise AssertionError((word, *error.args)) from None

    def send(self, data, expect=None):
        os.write(self.master, data.encode() if isinstance(data, str) else data)
        if expect is not None:
            self.expect(expect)

    def dismiss(self, keys):
        """Send keys that close the dialog. The page under it stays in sight, so its text proves nothing."""
        self.send(keys)
        self.check(lambda t: not t.box())

    def settle(self):
        """Wait until the client has read its input, before a resize gives that another meaning."""
        waiting = lambda: struct.unpack("i", fcntl.ioctl(self.slave, termios.FIONREAD, b"\0"*4))[0]
        self.check(lambda t: not waiting())

    def mouse(self, x, y, button=0, release=False):
        self.send(f"\x1b[<{button};{x+1};{y+1}{'m' if release else 'M'}")

    def click(self, x, y, button=0):
        self.mouse(x, y, button)
        self.mouse(x, y, button, True)

    def close(self):
        self.send("q")
        # A frame that nobody reads fills the terminal, and the client waits to finish it.
        end = time.monotonic()+4
        while self.app.poll() is None and time.monotonic() < end:
            self.pump()
        assert self.app.wait(1) == 0
        after = termios.tcgetattr(self.slave)
        # Darwin sets PENDIN when switching back to cooked mode.
        for flags in [self.original, after]:
            flags[3] &= ~getattr(termios, "PENDIN", 0)
        assert after == self.original, [(i, a, b) for i, (a, b) in enumerate(zip(self.original, after)) if a != b]

    def __enter__(self):
        return self

    def __exit__(self, error, value, trace):
        try:
            if error is None:
                self.close()
        finally:
            if self.app.poll() is None:
                self.app.kill()
                self.app.wait()
            os.close(self.slave)
            os.close(self.master)


if __name__ == "__main__":
    with Tui() as t:
        t.expect(os.environ.get("EXPECT_ROW", "pilot"))
