"""Drive the built terminal client through a private pty. No Rex or login shell."""
import errno
import fcntl
import os
import pty
import select
import struct
import subprocess
import termios
import time

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 96, 0, 0))
original = termios.tcgetattr(slave)
with subprocess.Popen([os.environ["R"], "tui"], stdin=slave, stdout=slave, stderr=slave) as app:
    def expect(word, timeout=6):
        deadline = time.monotonic() + timeout
        output = b""
        while word not in output and time.monotonic() < deadline:
            if select.select([master], [], [], 0.2)[0]:
                try:
                    output += os.read(master, 65536)
                except OSError as exc:
                    if exc.errno != errno.EIO:
                        raise
                    break
            if app.poll() is not None:
                break
        assert word in output, (word, output[-1500:])
    try:
        expect(os.environ.get("EXPECT_ROW", "pilot").encode())
        os.write(master, b"q")
        assert app.wait(4) == 0
    finally:
        if app.poll() is None:
            app.kill()
            app.wait()
        after = termios.tcgetattr(slave)
        # Darwin sets PENDIN (retype pending input) while switching back to cooked mode.
        for flags in [original, after]:
            flags[3] &= ~getattr(termios, "PENDIN", 0)
        assert after == original, [(i, a, b) for i,(a,b) in enumerate(zip(original, after)) if a != b]
        os.close(slave)
        os.close(master)
