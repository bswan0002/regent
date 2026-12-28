"""Drive the built terminal client through a private PTY. No login shell."""
import codecs
import errno
import fcntl
import os
import pty
import queue
import re
import select
import signal
import struct
import subprocess
import termios
import threading
import time
from typing import NamedTuple
import unicodedata

# Reconstruct the subset of VT operations emitted by terminal.Screen. Testing
# the visible page catches stale details and actions on clipped selections.
escape = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|[()][0-9A-Za-z]|[@-OQ-Z\\^_])")

# A row of the Fleet as src/fleet_draw.blood lays it out: a mark, then the guides of the tree, the state and
# the name of a Thread, or the fold, the name and the count of a project.
fleet_row = re.compile(r".(?: (?:[│├└|+`] |  )*[●◐■◌◔‖⊘□○*~?x:=#.-] (?P<thread>\S+)|[▾▸+-] (?P<project>.+?)  \d+)(?= |$)")

# The background of the selected row. Its mark says something else while a Thread moves.
selection = (44, 49, 58)


class Row(NamedTuple):
    """A Thread or a project in the list of the Fleet: where its name is, and its words without the pane beside it."""
    name: str
    x: int
    y: int
    text: str
    selected: bool
    project: bool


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
        self.arrived = queue.SimpleQueue()
        self.closing = threading.Event()
        self.reader = threading.Thread(target=self._drain, daemon=True)
        self.reader.start()

    def _drain(self):
        """Take what the client draws as it comes. It would wait, in the middle of a frame, for a test that does
        something else. The page changes only when the test reads, so that it holds still in between."""
        while not self.closing.is_set():
            if select.select([self.master], [], [], .1)[0]:
                try:
                    data = os.read(self.master, 65536)
                except OSError as exc:
                    if exc.errno != errno.EIO:
                        raise
                    return
                if not data:
                    return
                self.arrived.put(data)

    def _read(self, wait):
        """Bring the page up to date, once something is drawn or the wait is over. Whether anything was."""
        drawn, end = False, time.monotonic()+wait+.25
        try:
            # The parts of one frame come close together. A client that never pauses must not hold the test.
            while not drawn or time.monotonic() < end:
                self.parse(self.arrived.get(timeout=wait) if wait else self.arrived.get_nowait())
                drawn, wait = True, .005
        except queue.Empty:
            pass
        return drawn

    def resize(self, cols, rows):
        if hasattr(self,"app"):
            self._read(0)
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

    def _layout(self):
        """The column of the divider beside the Fleet's list, or the width without one, and the line of the
        rule that ends the list. The details of the selection are right of the one or below the other."""
        _, top, _, bottom = self.edges() or (0, self.h, 0, 0)
        # The divider is a line from the top of the list to its end, but for a dialog. So can a guide of the
        # tree be, but the pane takes less than half of the screen.
        body = [row for y,row in enumerate(self.cells[2:-2], 2) if not top <= y <= bottom]
        split = next((x for x in range(self.w-1, self.w//2, -1) if body and all(row[x] in "│|" for row in body)), self.w)
        rule = next((y for y,line in enumerate(self.lines[2:-1], 2)
                     if len(line) == self.w and not line.strip("─-┬┴+")), self.h-1)
        return split, rule

    @property
    def details(self):
        """The lines that the Fleet says of the selection, from the pane beside the list or the strip below it."""
        split, rule = self._layout()
        lines = [line[split+1:] for line in self.lines[2:rule]] if split < self.w else self.lines[rule+1:-2]
        return [line.strip() for line in lines]

    @property
    def rows(self):
        """The rows of the Fleet's list whose names are in sight, from the top."""
        left, top, _, bottom = self.edges() or (self.w, self.h, 0, 0)
        split, rule = self._layout()
        found = []
        for y,line in enumerate(self.lines[1:rule], 1):
            end = min(split, left) if top <= y <= bottom else split
            text = line[:end].rstrip()
            match = fleet_row.match(text)
            kind = match and ("thread" if match["thread"] else "project")
            # A name that reaches the edge of a dialog may go on below it.
            if match and match.end(kind) < end:
                found.append(Row(match[kind], match.start(kind), y, text, self.style(0, y).bg == selection, kind == "project"))
        return found

    def row(self, name):
        """The words of the row with this name. Empty when it is not in sight."""
        return next((row.text for row in self.rows if row.name == name), "")

    @property
    def selected(self):
        """The name on the selected row. None when it is not in sight."""
        return next((row.name for row in self.rows if row.selected), None)

    def find(self, name):
        """Wait until exactly one row in sight has this name, and give that row."""
        self.check(lambda t: [row.name for row in t.rows].count(name) == 1, what=f"one row named {name}")
        return next(row for row in self.rows if row.name == name)

    def select(self, name):
        """Select a row that is in sight. Only a right click does that and nothing else to the list."""
        row = self.find(name)
        self.click(row.x, row.y, 2)
        if not row.project:
            # Its menu opens too, and may cover the name.
            self.check(lambda t: t.box(), what=f"the menu of {name}")
            self.dismiss("\x1b")
        self.check(lambda t: t.selected == name, what=f"{name} selected")

    def expect_approval(self, name, tool, file):
        """Wait until the Fleet says that this Thread, and no other, waits for the user to allow one call of a tool
        on a file. The details must be the Thread's and name the call that waits. Its row need only count it.
        For a screen with the details below the list, as the pane beside it cuts a call short."""
        self.select(name)
        heading = re.compile(rf"{re.escape(name)} .*\bneeds approval\b")
        call = re.compile(rf"^! {re.escape(tool)}: .*(?<![\w.-]){re.escape(file)}(?![\w.-])", re.M)
        self.check(lambda t: re.search(r"!1\b", t.row(name)) and re.search(r"\b1 approval\b", t.lines[0])
                   and heading.match(said := "\n".join(t.details)) and call.search(said),
                   what=f"{name} waits for approval of {tool} on {file}")

    def click_row(self, name, x=None, button=0):
        """Click a row on its name, or at a column. At column 0 that folds a Thread with others below it."""
        row = self.find(name)
        self.click(row.x if x is None else x, row.y, button)

    def pump(self, wait=.05):
        """Read what is drawn for as long as this."""
        end = time.monotonic()+wait
        while True:
            left = end-time.monotonic()
            self._read(max(0, left))
            if left <= 0:
                return

    def check(self, predicate, timeout=5, what=None):
        """Wait until the page is as the predicate says. `what` names that in a failure."""
        end = time.monotonic()+timeout
        while time.monotonic() < end:
            gone = self.app.poll() is not None
            drawn = self._read(.08)
            if predicate(self):
                return
            # All that the client drew before it ended still counts.
            if gone and not drawn:
                break
        raise AssertionError((*filter(None, [what]), self.app.poll(), self.text, self.raw[-320:]))

    def rest(self, quiet=.6):
        """Read until nothing is drawn for a while. The client looks for changes four times a second."""
        end = time.monotonic()+10
        while self._read(quiet):
            assert self.app.poll() is None and time.monotonic() < end, (self.app.poll(), self.text)

    def expect(self, word, timeout=5):
        self.check(lambda t: word in t.text, timeout, word)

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
        self.check(lambda t: t.app.poll() is not None, what="the end of the client")
        assert self.app.returncode == 0, (self.app.returncode, self.text)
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
            self.release()

    def release(self):
        """End the client if it still runs, and let go of the terminal. `with` does this."""
        if self.app.poll() is None:
            self.app.kill()
            self.app.wait()
        os.close(self.slave)
        # The end of the output ends the reader, unless a program that the client started still has the terminal.
        self.reader.join(1)
        self.closing.set()
        self.reader.join()
        os.close(self.master)
        while self._read(0):
            pass


if __name__ == "__main__":
    from scratch import home, read, run, until

    # A client that draws more than a terminal holds goes on, although the test reads nothing.
    busy = home/"busy"
    busy.write_text("""#!/bin/sh
stty raw -echo
i=0; while [ $i -lt 4000 ]; do printf '\\033[1;1Hframe %s, and more to fill the terminal with' $i; i=$((i+1)); done
touch "$REGENT_HOME/drew"
while [ "$(dd bs=1 count=1 2>/dev/null)" != q ]; do :; done
stty sane
i=0; while [ $i -lt 4000 ]; do printf '\\033[1;1Hlast %s, and more to fill the terminal with' $i; i=$((i+1)); done
""")
    busy.chmod(0o700)
    with Tui(executable=busy) as t:
        blank = t.text
        until(lambda: (home/"drew").exists())
        assert t.text == blank == "\n" * 23, "the page changed while nobody read"
        t.expect("frame 3999,")
        t.close = lambda: (t.send("q"), t.app.wait(5))
    # What it draws at its end is not lost, whether the test still reads or is done.
    assert t.lines[0].startswith("last 3999,"), t.text
    with Tui(executable=busy) as t:
        t.send("q")
        t.app.wait(8)
        t.expect("last 3999,")
        t.close = lambda: None

    # A Thread is found by its whole name, not by where it is or by another row that has the word.
    root = home/"pilots"
    root.mkdir()
    run("project", "add", str(root))
    pilot = read("new", "captain", "-H", "none", cwd=root)["id"]
    child = read("new", "pilot-2", "-H", "none", "--parent", pilot)["id"]
    read("new", "co-pilot", "-H", "none", "--parent", child)
    mate = read("new", "mate", "--parent", pilot)["id"]
    run("send", mate, "sh: sleep 60 # for pilot-2 or co-pilot")
    names = ["pilots", "captain", "pilot-2", "co-pilot", "mate", "Unscoped", "pilot"]
    for flags, cols, rows in [([], 140, 24), ([], 140, 12), ([], 100, 28), (["--ascii"], 140, 24), (["--ascii"], 80, 28)]:
        with Tui("--all", *flags, cols=cols, rows=rows, cwd=root) as t:
            t.check(lambda t: sorted(row.name for row in t.rows) == sorted(names), what=names)
            for name in ["co-pilot", "pilot", "pilots"]:
                t.select(name)
                assert len(t.row(name)) < (cols if cols < 120 else 100), t.text
            assert "or co-pilot" in t.row("mate") and not t.row("co"), t.text
            # At its left edge a click folds. On its name it opens the Thread.
            t.click_row("pilot-2", x=0)
            t.check(lambda t: "+1" in t.row("pilot-2") and not t.row("co-pilot"))
            t.click_row("pilots")
            t.check(lambda t: not t.row("captain"))
            t.click_row("pilots")
            t.click_row("mate")
            t.check(lambda t: "mate" in t.lines[0] and "Message" in t.text)
            t.send("\x1b", "Fleet  Inbox")
            t.click_row("pilot-2", button=2)
            t.check(lambda t: t.box())
            t.dismiss("\x1b")
            # A dialog hides rows, and has none of its own.
            t.send("\x10", "Find a Thread")
            t.check(lambda t: t.box() and all(row.name in names for row in t.rows))
            t.dismiss("\x1b")
    run("stop", mate)

    # The guide of a sibling further down is a line over the whole list, and no divider.
    for i in range(4):
        run("new", f"deep{i}", "-H", "none", "--parent", child)
    with Tui("--project", "pilots", "--ascii", cols=80, rows=7) as t:
        t.expect("captain")
        t.send("g" + "j" * 7)
        t.check(lambda t: [row.name for row in t.rows] == ["deep0", "deep1", "deep2", "deep3"])
        t.select("deep1")

    # Selecting a row neither scrolls the list nor takes a project for the Thread that has its name.
    twin = home/"twin"
    twin.mkdir()
    run("project", "add", str(twin))
    for name in ["twin", "other", *(f"more{i}" for i in range(12))]:
        run("new", name, "-H", "none", cwd=twin)
    for flags in [[], ["--ascii"]]:
        with Tui("--project", "twin", *flags, cols=80, rows=15) as t:
            t.check(lambda t: t.selected == "twin" and t.row("other"))
            t.select("other")
            # While a Thread moves, the marks say where to, and the selection stays.
            t.send("Ml", "inside twin")
            t.check(lambda t: t.selected == "other")
            t.send("\x1b", "Move cancelled")
            t.send("g\x1b[F", "more11")
            assert not t.selected, t.text
            t.select("more11")
