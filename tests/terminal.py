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
from typing import NamedTuple
import unicodedata

# Reconstruct the subset of VT operations emitted by terminal.Screen. Testing
# the visible page catches stale details and actions on clipped selections.
escape = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|[()][0-9A-Za-z]|[@-OQ-Z\\^_])")


class Style(NamedTuple):
    """How a cell is drawn. A color is None for the terminal's own, its number up to 255, or its RGB."""
    fg: object = None
    bg: object = None
    bold: bool = False
    dim: bool = False
    italic: bool = False
    underline: bool = False
    reverse: bool = False

    def then(self, codes):
        """This style after the parameters of an SGR sequence."""
        style, codes = self, codes.split(";")
        while codes:
            code, *more = codes.pop(0).split(":")
            n = int(code or 0)
            if n in (38, 48):
                if not more:
                    size = 4 if codes[:1] == ["2"] else 2
                    more, codes = codes[:size], codes[size:]
                # With colons, RGB may name a color space before its three numbers.
                color = tuple(int(v or 0) for v in more[-3:]) if more[:1] == ["2"] else int(more[-1] or 0)
                style = style._replace(**{"fg" if n == 38 else "bg": color})
            elif n == 0:
                style = Style()
            elif n == 4:
                style = style._replace(underline=more != ["0"])
            elif n in (1, 2, 3, 7):
                style = style._replace(**{{1: "bold", 2: "dim", 3: "italic", 7: "reverse"}[n]: True})
            elif n == 22:
                style = style._replace(bold=False, dim=False)
            elif n in (23, 24, 27):
                style = style._replace(**{{23: "italic", 24: "underline", 27: "reverse"}[n]: False})
            elif n in (39, 49):
                style = style._replace(**{"fg" if n == 39 else "bg": None})
            else:
                for first, field, color in ((30, "fg", 0), (40, "bg", 0), (90, "fg", 8), (100, "bg", 8)):
                    if first <= n < first+8:
                        style = style._replace(**{field: n-first+color})
        return style


class Tui:
    def __init__(self, *args, cols=104, rows=24, cwd=None, variables=None, executable=None, **env):
        self.master, self.slave = pty.openpty()
        self.pen = Style()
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
        self.styles = [[self.blank] * self.w for _ in range(self.h)]

    @property
    def blank(self):
        """The style of an erased cell, which keeps the background in use."""
        return Style(bg=self.pen.bg)

    def put(self, x, text, style):
        """Draw on the current row from column x. A wide character that loses one half loses the other."""
        row, styles = self.cells[self.y], self.styles[self.y]
        end = min(self.w, x+len(text))
        for left, other in ((x-1, x-1), (end-1, end)):
            if 0 <= left and other < self.w and unicodedata.east_asian_width(row[left]) in "WF":
                row[other], styles[other] = " ", self.blank
        row[x:end] = text[:end-x]
        styles[x:end] = [style] * (end-x)

    def style(self, x, y):
        return self.styles[y][x]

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
                if re.fullmatch(r"\x1b\[[0-9;:]*m", s):
                    self.pen = self.pen.then(s[2:-1])
                    continue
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
                        for grid, blank in ((self.cells, " "), (self.styles, self.blank)):
                            grid.pop(self.top if op == "S" else self.bottom - 1)
                            grid.insert(self.bottom - 1 if op == "S" else self.top, [blank] * self.w)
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
                    if 0 <= self.x < self.w:
                        self.put(self.x, " " * (a if op == "X" else self.w), self.blank)
                continue
            i += 1
            if ch == "\r":
                self.x = 0
            elif ch == "\n":
                self.y += 1
            elif ch == "\b":
                self.x = max(0, self.x-1)
            elif ch >= " " and not unicodedata.combining(ch):
                # A wide character covers the next cell too.
                shown = ch + " " * (unicodedata.east_asian_width(ch) in "WF")
                if 0 <= self.x < self.w and 0 <= self.y < self.h:
                    self.put(self.x, shown, self.pen)
                self.x += len(shown)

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

    def rest(self, quiet=.6):
        """Read until nothing is drawn for a while. The client looks for changes four times a second."""
        end = time.monotonic()+10
        while select.select([self.master], [], [], quiet)[0]:
            self.pump()
            assert self.app.poll() is None and time.monotonic() < end, (self.app.poll(), self.text)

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
