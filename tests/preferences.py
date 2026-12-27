"""Check TOML writes, private editor subprocesses and terminal ownership."""
import json
import os
import stat
import sys
import time
from scratch import config, home, read, run, until
from terminal import Tui


def file(name, program):
    path = config / name
    path.write_text(f"#!{sys.executable}\n"+program)
    path.chmod(0o700)
    return path


def setting(t, label, value):
    """The value stands at the right of its row, between the arrows that change it."""
    return any(label in line and value in line.split(label)[1].split() for line in t.lines)


script = r'''
import json, os, sys, termios, time
from pathlib import Path
here = Path.cwd()
args = sys.argv[1:]
if Path(sys.argv[0]).name == "code":
    assert "--wait" in args
    assert not os.isatty(0)
    (here/"gui-started").touch()
    deadline = time.monotonic()+5
    while not (here/"finish").exists() and time.monotonic()<deadline: time.sleep(.05)
    (here/"gui-done").touch()
else:
    assert os.isatty(0)
    state = termios.tcgetattr(0)[3]
    assert state & termios.ECHO and state & termios.ICANON
    if (here/"break").exists():
        Path(args[-1]).write_text("unknown = 3\n")
with (here/"editor-args").open("a") as f:
    print(json.dumps(args),file=f)
'''
file("my editor",script)
file("code",script)
file("wrong","raise SystemExit(34)")
out = config/"editor-args"
target = home/"custom.toml"
settings = config/"config.toml"
initial = b'''# settings
[tui] # view
open   =  'chat'  # keep
editor = ["./my editor","literal *", "$HOME"]
[tui.colors]
accent = "#719ac3"
'''.replace(b"\n", b"\r\n")
target.write_bytes(initial)
target.chmod(0o640)
settings.symlink_to("../custom.toml")
root = home/"work space"
root.mkdir()
run("project","add",str(root),"--name","desk")
proj = config/"projects/desk.toml"
proj.write_text(proj.read_text() + '\n[roles.reviewer]\nmodel="test"\n')
(config/"roles").mkdir(exist_ok=True)
markdown = config/"roles/reviewer.md"
(config/"roles/reviewer.toml").write_text('harness="claude"\ninstructions_file="roles/reviewer.md"\n')
markdown.write_text("Review it.\n")
agent = read("new","worker","-r","reviewer",cwd=root)["id"]
# Regent cannot read it now, and the person can still open it to fix it.
markdown.write_bytes(b"\xff")
with Tui(cwd=root,VISUAL="./wrong",EDITOR="./wrong",rows=30,COLORTERM="truecolor") as t:
    t.expect("worker")
    assert b"113;154;195" in t.raw, t.raw[:420]
    t.send("\x10>settings\r", "Enter opens")
    t.send("\r","Saved")
    assert settings.is_symlink() and stat.S_IMODE(target.stat().st_mode)==0o640
    assert target.read_bytes()==initial.replace(b"'chat'",b'"attach"'),target.read_bytes()
    t.send("j\x1b[D","Select")
    # A screen with no room to draw them takes no click for them.
    t.resize(80,2)
    t.expect("Regent")
    t.click(30,0)
    time.sleep(.4)  # nothing shows that the click was read at this size
    t.resize(104,30)
    t.expect("Shortcut hints")
    t.click(*t.at("Shortcut hints"))
    t.check(lambda t: setting(t, "Shortcut hints", "Off"))
    assert b"hints = false\r\n" in target.read_bytes()
    t.send("\x10",">settings")
    t.dismiss("\x1b")
    assert "ctrl+p" not in t.lines[-1]
    t.send("\x10>shortcut hints\r")
    t.check(lambda t: setting(t, "Shortcut hints", "Off"))
    lock = config/"config.toml.lock"
    lock.write_text("theirs")
    t.send("\r","Another save")
    assert lock.read_text()=="theirs"
    lock.unlink()
    t.send("\r")
    t.check(lambda t: setting(t, "Shortcut hints", "On"))
    target.write_bytes(target.read_bytes().replace(b"hints = true",b"hints = false"))
    t.send("\r","changed elsewhere")
    assert b"hints = false" in target.read_bytes()
    t.send("\x1b",">shortcut hints")
    t.dismiss("\x1b")
    for label,path in [("edit global config",settings),("edit project config",proj),
                       ("edit role definition",proj),("edit global role",config/"roles/reviewer.toml"),("edit role instructions",markdown),
                       ("edit workspace",root/".regent.toml"),("open config directory",config)]:
        count = 0 if not out.exists() else len(out.read_text().splitlines())
        screens = t.raw.count(b"\x1b[?1049h")
        t.send("\x10>"+label+"\r")
        until(lambda:out.exists() and len(out.read_text().splitlines())>count)
        assert json.loads(out.read_text().splitlines()[-1]) == ["literal *", "$HOME", str(path)]
        # The last editor's notice can still show, so wait for Regent to take the terminal back.
        t.check(lambda t:t.raw.count(b"\x1b[?1049h")>screens)
        t.expect("Closed")
    assert not (root/".regent.toml").exists()
    (config/"break").touch()
    t.send("\x10>edit global config\r","unknown")
    assert target.read_text()=="unknown = 3\n"
    (config/"break").unlink()
# An agent that drives the Fleet has the same commands.
target.write_text('[tui]\neditor = "./my editor"\n'.replace("./my editor", "'./my editor'"))
run("new","driver","-H","none",cwd=root)
with Tui(cwd=root,REGENT_AGENT=read("show","driver",cwd=root)["id"]) as t:
    t.expect("worker")
    t.send("\x10>edit global config\r","Closed")
    assert json.loads(out.read_text().splitlines()[-1]) == [str(settings)]
target.write_text('[tui]\neditor = "./code --reuse-window"\n')
with Tui(cwd=root) as t:
    t.expect("worker")
    t.send("\x10>edit global config\r","Opened")
    until(lambda:(config/"gui-started").exists())
    t.send("?","Fleet keys")
    assert not (config/"gui-done").exists()
    (config/"finish").touch()
    until(lambda:(config/"gui-done").exists())
    t.dismiss("?")
    assert json.loads(out.read_text().splitlines()[-1]) == ["--wait","--reuse-window",str(settings)]
target.write_text("[tui]\nhints=true\n")
with Tui(cwd=root,VISUAL="'./my editor' --mine",EDITOR="./wrong") as t:
    t.expect("worker")
    t.send("\x10>edit global config\r","Closed")
    assert json.loads(out.read_text().splitlines()[-1]) == ["--mine",str(settings)]
    target.chmod(0o440)
    t.send("\x10>settings\r","Enter opens")
    t.send("\r","cannot write")
    assert target.read_text()=="[tui]\nhints=true\n"
    target.chmod(0o640)
    t.send("\x10",">settings")
    t.dismiss("\x1b")
