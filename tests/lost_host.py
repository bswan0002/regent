"""A host, its harness or its store goes away while the others keep running."""
import os
import shutil
import signal
import time

from scratch import home, read, run, until


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def written(path):
    return int(until(lambda: path.exists() and path.read_text().strip()))


# Every pid below is one that this scenario's own store or fixture command recorded.
# The command ignores TERM, and its child outlives it unless the whole group is ended.
script = 'trap "" TERM; sh -c \'trap "" TERM; echo $$ > "$REGENT_HOME/child"; while :; do sleep 1; done\' & ' \
         'echo $$ > "$REGENT_HOME/leader"; wait; while :; do sleep 1; done'
run("new", "stuck", "--", "sh", "-c", script)
work = run("send", "stuck", "--ask", "never ends")
leader, child = written(home / "leader"), written(home / "child")
os.kill(until(lambda: read("show", "stuck")["host"]), signal.SIGKILL)
run("stop", "stuck")
assert read("show", work)["state"] == "Cancelled"
until(lambda: not alive(leader) and not alive(child), 25)
until(lambda: not read("show", "stuck")["host"])
assert read("show", "stuck")["pid"] == 0

# This one goes with its host, at once, and leaves a child that ignores TERM. The Request
# starts again only when that child is gone, also when the daemon restarts meanwhile.
script = """[ ! -e "$REGENT_HOME/second" ] || { kill -0 "$(cat "$REGENT_HOME/second")" 2>/dev/null && echo beside || echo alone; exit; }
sh -c 'trap "" TERM; echo $$ > "$REGENT_HOME/second"; while :; do sleep 1; done' &
while kill -0 $PPID 2>/dev/null; do sleep .1; done"""
run("new", "leaves", "--", "sh", "-c", script)
work = run("send", "leaves", "--ask", "go")
child, harness = written(home / "second"), until(lambda: read("show", "leaves")["pid"])
os.kill(read("show", "leaves")["host"], signal.SIGKILL)
until(lambda: not alive(harness))
os.kill(read("daemon", "status")["pid"], signal.SIGKILL)
assert run("wait", work, "--timeout", "25s", timeout=30) == "alone"
assert not alive(child)

# What a command leaves running when it ends by itself is its own business.
run("new", "ends", "--", "sh", "-c", '(sleep 1; touch "$REGENT_HOME/kept") > /dev/null 2>&1 & echo ok')
assert run("send", "ends", "--wait", "go") == "ok"
until(lambda: (home / "kept").exists())
until(lambda: not list((home / "hosts").glob("*.lock")))

# The harness dies between turns. Its host is paused only to hold open the moment
# between the daemon giving it mail and the host asking for it.
run("new", "idle", "-H", "pi")
run("send", "idle", "--wait", "warm")
warm = read("show", "idle")
assert warm["host"] and warm["pid"]
os.kill(warm["host"], signal.SIGSTOP)
try:
    os.kill(warm["pid"], signal.SIGKILL)
    late = run("send", "idle", "--ask", "late work")
    until(lambda: read("show", "idle")["turn"])
finally:
    os.kill(warm["host"], signal.SIGCONT)
assert "late work" in run("wait", late, "--timeout", "12")
assert read("show", late)["state"] == "Done"

# Hosts wait for a daemon to come back, but not once their store has gone.
run("new", "claude")
run("send", "claude", "--wait", "warm")
run("new", "command", "--", "sh", "-c", "exec sleep 60")
run("send", "command", "go")
until(lambda: read("show", "command")["pid"])
command = read("show", "command")
left = [read("show", "claude")["host"], command["host"], command["pid"]]
assert all(left)
os.kill(read("daemon", "status")["pid"], signal.SIGKILL)
time.sleep(1)
assert all(map(alive, left)), "a host did not wait for its daemon"
shutil.rmtree(home)
until(lambda: not any(map(alive, left)), 10)
