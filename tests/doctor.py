"""Use only fake harnesses, a fake Rex and a disposable Claude marketplace."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from scratch import cli, config, home, read, run, until

home.mkdir(mode=0o700, exist_ok=True)
root = Path(__file__).resolve().parents[1]
tools = home / "fake"
tools.mkdir()
profile = home / "claude"
profile.mkdir()
os.environ.update(CLAUDE_CONFIG_DIR=str(profile), REGENT_SYSTEM_ROOT=str(home),
                  PATH=f"{tools}:/usr/bin:/bin", REGENT_REX=str(tools/"rex"),
                  REX_SERVER="unix://" + str(home / "absent"), REGENT_DAEMON_IDLE_SECONDS="100")


def tool(name, script):
    # Installers link a name on PATH to a versioned file.
    path = home / "versions" / name
    path.parent.mkdir(exist_ok=True)
    path.write_text(f"#!{sys.executable}\n" + script)
    path.chmod(0o700)
    (tools / name).unlink(missing_ok=True)
    (tools / name).symlink_to(path)


for name, version in [("node", "v24.18.0"), ("codex", "codex-cli 0.179.0"), ("pi", "1.11.0"),
                      ("opencode", "opencode v2.5.1"), ("git", "git version 2.45.0")]:
    tool(name, f"import sys\nassert sys.argv[1:] == ['--version']\nprint({version!r})")
tool("rex", """import sys
assert sys.argv[1] == '-S' and sys.argv[2].endswith('/absent') and sys.argv[3] == '--autostart=false'
print('rex 1.0.1' if sys.argv[4] == 'version' else '{"rex_version":"1.0.1"}')
""")
tool("claude", r'''import json, os, subprocess, sys, time
from pathlib import Path
root = Path(os.environ["CLAUDE_CONFIG_DIR"])
args = sys.argv[1:]
if args == ["--version"]:
    print("2.1.357 (Claude Code)")
elif args[0] == "plugin":
    with (root/"steps").open("a") as out:
        print(json.dumps(args), file=out)
    plugins = root / "plugins"
    plugins.mkdir(exist_ok=True)
    known = plugins/"known_marketplaces.json"
    if args[1:3] == ["marketplace", "add"]:
        # As Claude Code 2.1.358 does: another folder under the same name replaces the first, and
        # the plugin stays installed. It is then read from that folder, not from its cached copy.
        known.write_text(json.dumps(dict(regent=dict(
            source=dict(source="directory", path=args[3]), installLocation=args[3]))))
    else:
        assert args == ["plugin", "install", "regent@regent"] and known.exists()
        copy = plugins/"cache/regent/regent/0.0.0"
        copy.mkdir(parents=True)
        entry = dict(scope="user", installPath=str(copy))
        (plugins/"installed_plugins.json").write_text(json.dumps({"plugins":{"regent@regent":[entry]}}))
        (root/"settings.json").write_text(json.dumps({"enabledPlugins":{"regent@regent":True}}))
else:
    env = os.environ
    marker = root / env["REGENT_THREAD_ID"]
    while not (root/"done").exists():
        if not marker.exists():
            reply = subprocess.check_output([env["REGENT_CLI"], "_deliver"], text=True)
            if reply: marker.write_text(reply)
        time.sleep(.1)
''')


def stuck():
    children = []
    try:
        for name in ["seen", "unseen"]:
            run("new", name)
            children.append(subprocess.Popen([cli, "attach", name, "--here", "--idle-wake", "channel"], cwd=home))
            until(lambda: read("show", name)["attached"])
            mid = run("send", name, "--ask", "stuck " + name)
            info = read("show", name)
            marker = profile / info["id"]
            until(marker.exists)
            if name == "seen":
                path = Path(info["transcript"])
                assert profile in path.parents
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps(dict(type="user", uuid=json.loads(marker.read_text())["id"]))+"\n")
        assert read("doctor")["ok"]
        time.sleep(61)
        checks = json.loads(run("doctor", "--json", fail=True))["checks"]
        bad = next(c for c in checks if c["id"] == "deliveries")
        assert "unseen" in bad["summary"] and "m1" in bad["summary"] and "--fix" in bad["fix"], bad
        assert read("doctor", "--fix")["ok"]
        assert read("show", "m1")["state"] == "Waiting"
        assert read("show", "m2")["state"] == "Queued"
        assert all(read("show", n)["attached"] for n in ("seen","unseen"))
        assert read("doctor")["ok"]
    finally:
        (profile/"done").touch()
        for child in children:
            if child.poll() is None:
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    child.terminate()
                    child.wait(timeout=5)


if __name__ == "__main__" and "--stuck" in sys.argv:
    stuck()

def plugin(first):
    """A plugin that Claude would load from anywhere but this build is found, and init moves it here."""
    known = profile / "plugins/known_marketplaces.json"
    steps = profile / "steps"

    def check():
        return next(c for c in read("doctor")["checks"] if c["id"] == "claude-plugin")

    def init_says(outcome, commands):
        before = len(steps.read_text().splitlines())
        assert read("init", str(first))["plugin"]["outcome"] == outcome
        ran = [json.loads(line) for line in steps.read_text().splitlines()[before:]]
        assert ran == commands, ran
        assert check()["status"] == "ok", check()

    here = json.loads(known.read_text())["regent"]["installLocation"]
    add = ["plugin", "marketplace", "add", here]
    other = home / "earlier"
    shutil.copytree(root / "plugins", other / "plugins")
    shutil.copytree(root / ".claude-plugin", other / ".claude-plugin")

    def source(kind):
        known.write_text(json.dumps(dict(regent=dict(source=dict(source=kind), installLocation=str(other)))))

    # The same files elsewhere work today, and the next upgrade would not reach them.
    source("directory")
    assert check()["status"] == "warn" and str(other) in check()["summary"] and here in check()["fix"], check()
    init_says("refreshed", [add])
    # Other files are the plugin of another Regent.
    source("directory")
    (other / "plugins/regent/hooks/launch.sh").write_text("exit 1\n")
    assert check()["status"] == "warn" and "launch.sh" in check()["summary"], check()
    init_says("refreshed", [add])
    # A checkout that was deleted.
    source("directory")
    other.rename(home / "deleted")
    assert check()["status"] == "warn", check()
    init_says("refreshed", [add])
    # A marketplace that is not a folder: Claude runs its own copy, which here is empty.
    source("github")
    assert check()["status"] == "warn" and "cache" in check()["summary"], check()
    init_says("refreshed", [add])


def init():
    # Checking cold setup must neither start a daemon nor write a config.
    cold = read("doctor")
    assert cold["ok"] and not (home / "generation").exists() and not (config / "config.toml").exists(), cold
    first = home / "first"
    first.mkdir()
    report = read("init", "-y", str(first), "--harness", "claude", "--model", "fixture",
                  "--permission-mode", "manual", "--no-plugin")
    assert report["doctor"]["ok"] and report["plugin"]["outcome"] == "skipped", report
    assert report["project"]["outcome"] == "added" and not (profile/"steps").exists()
    file = Path(report["project"]["declaration"]["file"])
    original = file.read_text()
    assert "fixture" in original and "manual" in original
    again = read("init", str(first), "--name", "other")
    assert again["project"]["outcome"] == "kept" and file.read_text() == original
    assert again["plugin"]["outcome"] == "installed" and again["doctor"]["ok"], again
    assert read("init", str(first))["plugin"]["outcome"] == "present"
    assert len((profile/"steps").read_text().splitlines()) == 2
    plugin(first)
    trust = profile / ".claude.json"
    trust.write_text(json.dumps(dict(projects={str(home): dict(hasTrustDialogAccepted=True)})))
    for path in ["etc/claude-code", "Library/Application Support/ClaudeCode"]:
        managed = home / path / "managed-settings.json"
        managed.parent.mkdir(parents=True)
        managed.write_text(json.dumps(dict(channelsEnabled=True, allowedChannelPlugins=[
            dict(plugin="regent", marketplace="regent")])))
    checks = {c["id"]: c for c in read("doctor")["checks"]}
    for key in ["git", "node", "rex", "claude-plugin", "claude-sdk", "claude-trust", "channel-allowlist",
                "pi-extension", "codex-adapter", "opencode-adapter", "daemon", "deliveries"]:
        assert checks[key]["status"] == "ok", checks[key]
    (profile/"settings.json").write_text("{}")
    assert "disabled" in run("doctor")
    # A real terminal, with an invalid choice first. Canonical input can queue
    # all answers in one write and init must stop reading at each newline.
    import pty
    master, slave = pty.openpty()
    demo = home / "demo"
    demo.mkdir()
    with subprocess.Popen([cli, "init", str(demo), "--no-plugin"], cwd=home, stdin=slave,
                          stdout=slave, stderr=subprocess.PIPE) as child:
        os.close(slave)
        try:
            os.write(master, b"Bad!\npicked\nunknown\npi\nchosen\nmanual\n")
            import select
            end = time.monotonic()+7
            observed = b""
            while child.poll() is None and time.monotonic() < end:
                if select.select([master], [], [], .1)[0]:
                    try:
                        observed += os.read(master, 8192)
                    except OSError:
                        break
            assert child.poll() is not None or time.monotonic()<end, observed[-250:]
            assert child.wait(timeout=2) == 0, child.stderr.read()
            assert b"Default harness" in observed
        finally:
            os.close(master)
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=3)
    picked = (config/"projects/picked.toml").read_text()
    assert all(chunk in picked for chunk in ["pi", "chosen", "manual"]), picked
    other = home / "other"
    other.mkdir()
    run("project", "add", str(other), "--harness", "codex")
    tool("codex", "print('codex-cli 0.126.0')")
    assert "0.171.0" in run("doctor", fail=True)
    (tools/"codex").unlink()
    checks = json.loads(run("doctor", "--json", fail=True))["checks"]
    assert any(c["id"] == "codex" and c["status"] == "fail" and "PATH" in c["fix"] for c in checks)
    assert "human" in run("init", "-y", actor="not-a-human", fail=True)
    assert "choose one" in run("init", "-y", "a", "b", fail=True)
    assert "usage" in run("doctor", "extra", fail=True)


if __name__ == "__main__" and "--init" in sys.argv:
    init()
