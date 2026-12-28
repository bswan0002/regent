"""Exercise user actions via the terminal, verify outcomes through the CLI."""
import os
from scratch import config, home, read, run, until
from terminal import Tui

# Even a key binding error must never open a real multiplexer or read GitHub.
tools = home/"tools"
tools.mkdir()
for program, text in [
    ("rex", 'exit 1'),
    ("gh", 'echo x >> "$REGENT_HOME/fetched"\nprintf \'HTTP/2.0 200 OK\\n\\n{"number":42,"title":"Demo","state":"open","draft":true,"head":{"ref":"topic"},"base":{"ref":"main"}}\\n\'')
]:
    f = tools/program
    f.write_text("#!/bin/sh\n" + text.replace("$REGENT_HOME", str(home)) + "\n")
    f.chmod(0o700)
os.environ.update(PATH=f"{tools}:"+os.environ["PATH"], HOME=str(home))
for name in ("GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
    os.environ.pop(name, None)
layout = config/"open"
layout.write_text('#!/bin/sh\ncat > "$REGENT_HOME/layout-called"\nexit 2\n')
layout.chmod(0o700)
(config/"config.toml").write_text('[layouts]\ntab="open"\nfloat="open"\nfixture="open"\n')
root = home/"work"
root.mkdir()
run("project","add",str(root),"--name","desk")
lead = read("new","lead","-H","none",cwd=root)["id"]
child = read("new","kid","--parent",lead,"-H","none")["id"]
spare = read("new","outside","-H","none")["id"]
url = "https://github.com/other/project/pull/42"
run("pr","link",lead,url)
for i in range(16):
    run("new",f"row{i}","-H","none",cwd=root)
mid = run("send","human","hello inbox",actor=child)
run("set",child,"-H","claude")
assert len(read("tui","--ascii",cwd=root)) == 18
assert "use tui" in run("tui","--all","--project","desk",fail=True)
with Tui("--ascii", rows=15, cwd=root) as t:
    t.expect("lead")
    t.expect("#42")
    assert url.encode() in t.raw and "outside" not in t.text, (t.text,t.raw[-450:])
    t.send("?", "Fleet keys")
    t.send("?", "headless")
    t.send(" ", "+1")
    t.check(lambda s:not s.row("kid"))
    t.send("n", "kid")
    # The strip below the list is about the selection.
    t.check(lambda s:s.selected == "kid" and "\n kid  " in s.text)
    t.send("\x1b[F", "row15")
    t.send("X", "Select a visible row first")
    assert not read("show",child)["archived"]
    t.mouse(4,t.find("row15").y,64)
    t.check(lambda s:"row15" not in s.text)
    t.send("\x1b[H","lead")
    t.send("X", "Archive kid")
    t.send("n")
    t.check(lambda s:"Archive kid" not in s.text)
    t.click_row("desk")
    t.check(lambda s:not s.row("lead"))
    t.click_row("desk")
    t.click_row("kid",button=2)
    t.expect("Open in")
    t.send("jj\r", "fixture")
    t.send("G\r")
    until(lambda:(home/"layout-called").exists() and child in (home/"layout-called").read_text())
    t.send("pG", "outside")
    t.send("p", "lead")
    t.send("i", "hello inbox")
    assert read("show",mid)["state"] == "Queued"
    t.send("x")
    until(lambda:read("show",mid)["state"] != "Queued")
    t.send("a","Read")
    t.send("i","lead")
    t.select("kid")
    t.send("X","Archive kid")
    t.send("y")
    until(lambda:read("show",child)["archived"])
    t.send("a","archived")
    t.send("a")
    t.check(lambda s:"archived" not in s.text)
    t.select("lead")
    t.check(lambda s:"\n lead  " in s.text)
    job = run("run","--timeout","10s","--","sleep","8",actor=lead)
    t.expect("1 wait ")
    t.send("c")
    until(lambda:read("show",job)["state"]=="Cancelled")
    old = (home/"fetched").read_text()
    t.send("R")
    until(lambda:(home/"fetched").read_text()!=old)
    run("daemon","stop")
    t.expect("Lost connection")
    assert "lead" in t.text
    t.send("r")
    t.check(lambda s:"Lost connection" not in s.text and "lead" in s.text)
    t.select("lead")
    t.send("X","Archive lead")
    run("archive",lead)
    repeat = read("new","lead","-H","none",cwd=root)["id"]
    t.check(lambda s:"lead" in s.text and "row0" in s.text)
    t.send("y")
    t.check(lambda s:"Archive lead" not in s.text)
    assert not read("show",repeat)["archived"]
