"""List OpenCode's skills as the picker does, with the real opencode and a scripted one.

Each check has its own daemon, Thread and role. No model runs and no session
starts. Every profile is disposable.
REGENT_TEST_BINARY names the build.
"""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import traceback

HERE = Path(__file__).resolve().parent
REGENT = Path(os.environ.get("REGENT_TEST_BINARY", HERE.parent / "build/regent")).resolve()

# Answers as OpenCode 2.5.1 does on a busy machine: its own skills first, and the
# workspace's with the plugin list, long after ten equal reads.
FAKE = r'''#!PYTHON
import base64, http.server, json, os, sys, time, urllib.parse
mode = os.environ["FAKE_MODE"]
def note(**row):
    with open(os.environ["FAKE_LOG"], "a") as f: f.write(json.dumps(row) + "\n")
note(argv=sys.argv[1:], cwd=os.getcwd(), pid=os.getpid(), old=os.environ.get("OPENCODE_SERVER_PASSWORD"))
if mode == "exit":
    print("PRIVATE_OUTPUT"); sys.exit(3)
start = time.monotonic()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        note(path=url.path, query=urllib.parse.parse_qs(url.query))
        want = "Basic " + base64.b64encode(("opencode:" + os.environ["OPENCODE_PASSWORD"]).encode()).decode()
        ready = time.monotonic() - start > 2.5
        code = 200
        if self.headers["Authorization"] != want: code, body = 401, {}
        elif mode == "refuse": code, body = 500, {"message": "PRIVATE_OUTPUT"}
        elif mode == "crash": os._exit(4)
        elif url.path == "/api/plugin": body = {"data": [{"id": "config.skill"}] if ready and mode != "never" else []}
        elif mode == "missing": body = {}
        elif mode == "empty": body = {"data": []}
        else: body = {"data": [{"id": "own", "description": "Built in"}] + ([{"id": "team", "name": "Team"}] if ready else [])}
        if mode == "noisy": print("x" * 40000, flush=True)
        raw = json.dumps(body).encode()
        self.send_response(code); self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
print("server listening on http://127.0.0.1:%d" % s.server_port, flush=True)
s.serve_forever()
'''


@contextlib.contextmanager
def thread(root, cwd, path, args=(), **extra):
    """An idle Thread whose role gives OpenCode `args` and `extra`."""
    home = root / "home"
    home.mkdir()
    env = dict(PATH=path, HOME=str(home), TMPDIR=str(home), LANG="en_US.UTF-8", SHELL=str(HERE / "bin/login-shell"),
               REGENT_HOME=str(root / "state"), REGENT_CONFIG_DIR=str(root / "settings"), REGENT_DAEMON_IDLE_SECONDS="60",
               OPENCODE_DISABLE_AUTOUPDATE="true", OPENCODE_DISABLE_MODELS_FETCH="true")
    for key in ("CONFIG", "STATE", "DATA", "CACHE"):
        env[f"XDG_{key}_HOME"] = str(root / key.lower())
    (root / "settings/roles").mkdir(parents=True)
    table = "".join(f"{k} = {json.dumps(v)}\n" for k, v in extra.items())
    (root / "settings/roles/find.toml").write_text(f"[launch]\nargs = {json.dumps(list(args))}\n[launch.env]\n{table}")

    def cli(*words):
        done = subprocess.run([REGENT, *words], cwd=cwd, env=env, capture_output=True, text=True, timeout=30)
        assert done.returncode == 0, (words, done.stderr[-600:])
        return done.stdout

    try:
        cli("new", "pilot", "-H", "opencode", "--role", "find")
        row = json.loads(cli("show", "pilot"))
        yield env, json.dumps(dict(kind="skills", thread=row["id"], harness="opencode", dir=str(cwd)))
    finally:
        cli("daemon", "stop")


def start(env, job):
    child = subprocess.Popen([REGENT, "_find"], cwd=env["HOME"], env=env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    child.stdin.write(job)
    child.stdin.close()
    child.stdin = None
    return child


def members(group):
    rows = subprocess.check_output(["ps", "-axo", "pgid=,pid="], text=True).split("\n")
    return [r.split()[1] for r in rows if r.split()[:1] == [str(group)]]


def gone(group):
    end = time.monotonic() + 5
    while members(group):
        assert time.monotonic() < end, "the server outlived the search"
        time.sleep(.1)


def find(root, cwd, path, args=(), **extra):
    with thread(root, cwd, path, args, **extra) as (env, job):
        child = start(env, job)
        try:
            out, err = child.communicate(timeout=45)
            gone(child.pid)
        finally:
            if members(child.pid):
                os.killpg(child.pid, signal.SIGKILL)
    assert child.returncode == 0, err
    reply = json.loads(out)
    return {hit["item"]["target"]: hit for hit in reply["items"]}, reply["error"]


def fake(root, mode):
    program = root / "bin/opencode"
    program.parent.mkdir()
    program.write_text(FAKE.replace("PYTHON", sys.executable))
    program.chmod(0o755)
    log = root / "calls"
    extra = dict(FAKE_MODE=mode, FAKE_LOG=str(log), OPENCODE_SERVER_PASSWORD="inherited", OPENCODE_PASSWORD="inherited")
    return f"{program.parent}:/usr/bin:/bin", extra, lambda: [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []


def skill(folder, name):
    (folder / name).mkdir(parents=True)
    (folder / name / "SKILL.md").write_text(f"---\nname: Shown {name}\ndescription: Probe {name}\n---\nSay nothing.\n")


def real(root):
    cwd = root / "wörk & space"
    skill(cwd / ".opencode/skills", "regent-probe")
    skill(root / "role", "regent-role")
    skills, error = find(root, cwd, os.environ["PATH"], ["--log-level", "debug"],
                         OPENCODE_CONFIG_CONTENT=json.dumps({"skills": [str(root / "role")]}))
    assert not error, error
    for name in ("regent-probe", "regent-role"):
        pick = skills[name]["item"]
        assert (pick["kind"], pick["harness"], pick["path"], skills[name]["about"]) == ("skill", "opencode", "", f"Probe {name}")
    assert "report" in skills


def bare(root):
    """No setting empties the plugin list: OpenCode 2.5.1 keeps two, so this is a valid empty answer."""
    skill(root / ".opencode/skills", "regent-probe")
    assert find(root, root, os.environ["PATH"], OPENCODE_CONFIG_CONTENT=json.dumps({"plugins": ["-*"]})) == ({}, "")


def never(root):
    path, extra, _ = fake(root, "never")
    begun = time.monotonic()
    assert find(root, root, path, **extra) == ({}, "OpenCode's skills did not settle in 30 seconds")
    # `find` starts a daemon first, and checks that no process is left.
    assert 30 <= time.monotonic() - begun < 35


def late(root):
    cwd = root / "a&b c"
    cwd.mkdir()
    path, extra, calls = fake(root, "noisy")
    skills, error = find(root, cwd, path, ["--log-level", "debug"], **extra)
    assert list(skills) == ["own", "team"] and skills["own"]["about"] == "Built in", (skills, error)
    first, *rest = calls()
    assert first["argv"] == ["serve", "--hostname", "127.0.0.1", "--port", "0", "--log-level", "debug"], first
    assert first["cwd"] == str(cwd) and first["old"] is None, first
    assert all(c["query"] == {"location[directory]": [str(cwd)]} for c in rest)
    assert {c["path"] for c in rest} == {"/api/plugin", "/api/skill"}


def empty(root):
    path, extra, _ = fake(root, "empty")
    assert find(root, root, path, **extra) == ({}, "")


def refused(mode, reason):
    def check(root):
        path, extra, _ = fake(root, mode)
        skills, error = find(root, root, path, **extra)
        assert not skills and reason in error and "PRIVATE_OUTPUT" not in error, (mode, error)
    check.__name__ = mode
    return check


def absent(root):
    skills, error = find(root, root, "/usr/bin:/bin")
    assert not skills and error == "OpenCode did not start", error


def cancelled(root):
    path, extra, calls = fake(root, "late")
    with thread(root, root, path, **extra) as (env, job):
        child = start(env, job)
        try:
            end = time.monotonic() + 20
            while len(calls()) < 3:
                assert time.monotonic() < end and child.poll() is None
                time.sleep(.05)
            assert str(calls()[0]["pid"]) in members(child.pid)
        finally:
            os.killpg(child.pid, signal.SIGKILL)
            child.communicate()
        gone(child.pid)


def run(check):
    with tempfile.TemporaryDirectory(prefix="rgs-", dir="/tmp") as name:
        begun = time.monotonic()
        check(Path(name).resolve())
        return f"{check.__name__} ok {time.monotonic() - begun:.1f}s"


CHECKS = [never, real, bare, late, empty, absent, cancelled, refused("exit", "OpenCode did not start"),
          refused("refuse", "OpenCode did not list its skills"), refused("missing", "OpenCode sent no skill list"),
          refused("crash", "OpenCode")]
if __name__ == "__main__":
    print(subprocess.check_output(["opencode", "--version"], text=True).strip())
    failed = False
    with ThreadPoolExecutor(3) as pool:
        for check, task in [(c, pool.submit(run, c)) for c in CHECKS]:
            try:
                print(task.result(), flush=True)
            except Exception as error:
                failed = True
                print(f"{check.__name__} FAILED", *traceback.format_exception(error), flush=True)
    sys.exit(failed)
