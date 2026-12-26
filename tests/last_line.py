"""A command's last line reaches its Reply when it exits just as its host stops waiting for output."""
import subprocess
import sys
from scratch import home, run

# The command stops its own host, which is its parent, while the host waits for output. It then
# prints and exits. The host goes on with its wait used up and the exit already there.
script = home / "last"
script.write_text(f"""#!{sys.executable}
import os, signal, subprocess, sys, time
host = os.getppid()
time.sleep(.12)
os.kill(host, signal.SIGSTOP)
subprocess.Popen([sys.executable, "-c", f"import os, signal, time; time.sleep(.2); os.kill({{host}}, signal.SIGCONT)"],
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print("last line")
""")
script.chmod(0o700)
names = [f"c{i}" for i in range(6)]
for name in names:
    run("new", name, "--", str(script))
for _ in range(2):
    sent = [run("send", name, "--ask", "go") for name in names]
    answers = [run("wait", key, "--timeout", "20s") for key in sent]
    assert answers == ["last line"] * len(names), answers
