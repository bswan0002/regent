"""Exercise only an undisplayed Rex session created here. No client/window selection."""

from pathlib import Path
from product import Demo
import os
import json
import shlex
import shutil
import subprocess
import sys
import time
import uuid

product = Path(sys.argv[1]).resolve()
out = Path(sys.argv[2]).resolve()
os.chdir(Path(__file__).resolve().parents[2])
out.mkdir(parents=True, exist_ok=True)
rex = shutil.which("rex")
assert rex


def call(*args, check=True):
    return subprocess.run(
        [rex, *args, "--autostart=false"],
        text=True,
        capture_output=True,
        timeout=8,
        check=check,
    ).stdout


def inspect():
    return json.loads(call("session", "inspect", sid, "--json"))["windows"][0]


def zoom():
    return inspect().get("zoomed_block_id")


def capture(fmt="text"):
    return call("capture", "-s", sid, "-b", block, "--format", fmt)


def send(keys, b=None):
    args = [rex, "send", "--autostart=false", "-s", sid, "-b", b or block]
    subprocess.run(
        args, input=keys, text=True, capture_output=True, check=True, timeout=5
    )


def screen(label, want, zoomed=None):
    start = time.monotonic()
    while True:
        text = capture()
        done = all(s in text for s in want)
        if done and (zoomed is None or (zoom() == block) == zoomed):
            break
        if time.monotonic() - start > 5:
            raise ValueError((label, want, text[-1600:], zoom() == block))
        time.sleep(0.06)
    (out / (label + ".txt")).write_text(text)
    (out / (label + ".html")).write_text(capture("html"))
    (out / (label + ".vt")).write_text(capture("vt"))
    print(
        label,
        "zoomed" if zoom() == block else "normal",
        len(text.splitlines()),
        text.splitlines()[0][:80],
        flush=True,
    )
    return text


demo = Demo(product, 10000)
block = side = None
try:
    r = demo.ready
    env = r["env"]
    path = Path(env["REGENT_CONFIG_DIR"])
    focus = Path("chat-lab/demo/rex-focus.sh").resolve()
    with (path / "config.toml").open("a") as f:
        f.write(
            '\n[tui]\nchat_enter = ["/bin/sh", "'
            + str(focus)
            + '"]\nchat_leave = ["/bin/sh", "'
            + str(focus)
            + '"]\n'
        )
    # Only the lifecycle example needs real Rex. Git and gh keep the fixture's stubs.
    tool = Path(env["PATH"]) / "rex"
    tool.write_text(
        "#!/bin/sh\nexec /usr/bin/env HOME="
        + shlex.quote(os.environ["HOME"])
        + " TMPDIR="
        + shlex.quote(os.getenv("TMPDIR", "/tmp"))
        + " "
        + shlex.quote(rex)
        + ' "$@"\n'
    )
    env["PATH"] += ":/usr/bin:/bin"
    launch = 'exec /usr/bin/env -i REX_BLOCK="$REX_BLOCK" ' + shlex.join(
        [k + "=" + v for k, v in env.items()] + r["argv"]
    )
    created = json.loads(
        subprocess.check_output(
            [
                rex,
                "new",
                "regent-chat-" + uuid.uuid4().hex[:8],
                "-c",
                r["cwd"],
                "--autostart=false",
                "--json",
                "--shell=none",
                "--",
                "/bin/sh",
                "-c",
                launch,
            ],
            timeout=10,
        )
    )
    sid = created["session_id"]
    block = created["initial_windows"][0]["block_ids"][0]
    side = json.loads(
        subprocess.check_output(
            [
                rex,
                "split",
                "-s",
                sid,
                "-b",
                block,
                "--autostart=false",
                "--split=right",
                "--ratio",
                "60",
                "--focus=false",
                "-c",
                r["cwd"],
                "--json",
                "--shell=none",
                "--",
                "/usr/bin/env",
                "-i",
                "/bin/cat",
            ],
            timeout=10,
        )
    )["block_ids"][0]
    fleet = screen("fleet", ["atlas", "scout", "chat"], False)

    def click(name, frame):
        i, line = next(
            (i, row) for i, row in enumerate(frame.splitlines()) if name in row
        )
        x = line.index(name) + 1
        send(f"\x1b[<0;{x};{i + 1}M\x1b[<0;{x};{i + 1}m")

    click("atlas", fleet)
    screen("chat", ["atlas", "index is ready", "message"], True)
    send("\x1b[200~Draft for Kyoto\n京都の café\x1b[201~")
    screen("draft", ["Draft for Kyoto", "京都の café"], True)
    send("\x1b")
    after = screen("back", ["atlas", "scout", "chat"], False)
    click("brief", after)
    screen("brief", ["brief", "Question", "station list"], True)
    send("\x1b")
    screen("back2", ["atlas", "scout", "chat"], False)
    call("zoom", "-s", sid, "-b", block, "--on")
    send("\x1b[A")
    time.sleep(0.15)
    send("\r")
    screen("prezoom", ["atlas", "index is ready", "Draft for Kyoto"], True)
    send("\x1b")
    screen("retained", ["scout", "atlas", "chat"], True)
    time.sleep(0.45)
    assert zoom() == block, "a pre-existing zoom must survive leave"
    call("zoom", "-s", sid, "-b", block, "--off")
    print("PASS restored owned zoom twice and kept inherited zoom")
finally:
    if block:
        try:
            send("\x03")
        except subprocess.CalledProcessError:
            pass
    if side:
        try:
            send("\x04", side)
        except subprocess.CalledProcessError:
            pass
    time.sleep(0.45)
    demo.close()
