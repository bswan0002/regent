"""Chat's @ and / lists on a real PTY, checked against the stored Message."""
import json
from pathlib import Path
import shutil
import socket
import sys
import tempfile
import threading
import os
import scratch
from scratch import config, home, repo, until
from terminal import Tui

ESC, UP, DOWN, BACK = "\x1b", "\x1b[A", "\x1b[B", "\x7f"


def run(*args, **opts):
    return scratch.run(*args,**dict(dict(cwd=project),**opts))


def read(*args, **opts):
    return scratch.read(*args,**dict(dict(cwd=project),**opts))


def paste(text):
    return f"\x1b[200~{text}\x1b[201~"


def messages(name):
    return [read("show",e["message"]) for e in read("history",name,"--limit","100")["rows"] if e["event"] == "in"]


def picks(message):
    body = message["body"].encode()
    for m in message["mentions"]:
        assert body[m["start"]:m["end"]].decode() == "@"+m["target"], message
    return [(m["kind"],m["target"]) for m in message["mentions"]]


def pane(t):
    """The rows without the margin, and which of them names the draft below it."""
    margin = max(t.lines[0].find("‹"),0)
    lines = [line[margin:] for line in t.lines]
    return lines, max((i for i,line in enumerate(lines) if line.startswith(("Message ","Answer ","Reply to "))),default=None)


def draft(t):
    lines, edge = pane(t)
    if edge is None:
        return None  # another view covers the Chat
    assert lines[edge+1].startswith("› ") or not lines[edge+1], t.text
    # A wide character covers two cells of the fixture's grid.
    return lines[edge+1][2:].replace("▏","").replace("界 ","界").rstrip()


def listed(t):
    lines, edge = pane(t)
    return lines[1:edge]


def rows(t):
    return [line[2:].split("  ")[0].strip() for line in listed(t) if line[:3] in ("› @","  @","› /","  /")]


def chosen(t):
    return next((line[2:].split("  ")[0].strip() for line in listed(t) if line.startswith("› ")),"")


def choose(t, typed, row):
    t.send(typed)
    t.check(lambda t: chosen(t) == row)


def is_draft(t, text):
    t.check(lambda t: draft(t) == text and not rows(t))


def sent(t, name, n):
    t.send("\r")
    until(lambda: len(messages(name)) == n)
    is_draft(t,"")
    return messages(name)[-1]


def chat(t, name):
    line = next(i for i,line in enumerate(t.lines) if i and f" {name} " in line)
    # The first row of the tree is under the header and its rule.
    t.send("g"+"j"*(line-2)+"C","Message")
    assert name+" " in t.lines[0], t.text


project = repo(home/"project")
for path in ["src/tui/Chat.ts","my docs/a.md","my docs/read me.md","README.md","界/é.txt"]:
    (project/path).parent.mkdir(parents=True,exist_ok=True)
    (project/path).write_text("")
run("project","add",str(project))


def program(path, text):
    path.parent.mkdir(exist_ok=True)
    path.write_text("#!/usr/bin/env python3\n"+text)
    path.chmod(0o700)


def files():
    reader = read("new","reader","-H","none")["id"]
    hold = home/"hold"
    program(home/"bin/git",f"""import os, pathlib, sys, time
while pathlib.Path({str(hold)!r}).exists(): time.sleep(.02)
os.execv({shutil.which("git")!r}, ["git", *sys.argv[1:]])
""")
    with Tui(cwd=project,rows=20,cols=80,PATH=f"{home/'bin'}:{os.environ['PATH']}") as t:
        t.expect("reader")
        chat(t,"reader")
        # Accepting never sends. Undo and redo carry the selection.
        choose(t,"Fix 界 @chat","@src/tui/Chat.ts")
        t.expect("Enter insert")
        t.send("\r")
        is_draft(t,"Fix 界 @src/tui/Chat.ts")
        t.send("\x1a")
        t.check(lambda t: draft(t) == "Fix 界 @chat")
        t.send("\x19")
        is_draft(t,"Fix 界 @src/tui/Chat.ts")
        assert not messages("reader")
        t.send("now","now")
        m = sent(t,"reader",1)
        assert m["body"] == "Fix 界 @src/tui/Chat.ts now" and picks(m) == [("file","src/tui/Chat.ts")]
        assert m["mentions"][0]["start"] == 8
        # Tab goes on inside a directory, Enter selects it.
        choose(t,"@my","@my docs/")
        t.expect("Tab open")
        t.send("\t")
        t.check(lambda t: chosen(t) == "@my docs/a.md" and draft(t) == "@my docs/")
        choose(t,"read","@my docs/read me.md")
        t.send("\r")
        is_draft(t,"@my docs/read me.md")
        choose(t,"in @my","@my docs/")
        t.send("\r")
        is_draft(t,"@my docs/read me.md in @my docs/")
        assert picks(sent(t,"reader",2)) == [("file","my docs/read me.md"),("directory","my docs/")]
        # Up and Down wrap, a click takes its own row.
        t.send("@")
        t.check(lambda t: len(rows(t)) > 4 and "Searching" not in t.text)
        first, last = rows(t)[0], rows(t)[-1]
        t.send(UP)
        t.check(lambda t: chosen(t).endswith(last[-5:]))
        t.send(DOWN)
        t.check(lambda t: chosen(t) == first)
        t.click(6,next(i for i,line in enumerate(t.lines) if "@README.md" in line))
        is_draft(t,"@README.md")
        # Pasted and typed names are text, as is a selection that was edited.
        t.send(paste("not @src/tui/Chat.ts"),"not @src")
        assert not rows(t)
        t.send(" "+paste("or")+" @README.md x","README.md x")
        m = sent(t,"reader",3)
        assert m["body"] == "@README.md not @src/tui/Chat.ts or @README.md x" and picks(m) == [("file","README.md")]
        choose(t,"@read","@README.md")
        t.send("\r")
        is_draft(t,"@README.md")
        t.send(BACK+"s")
        t.check(lambda t: draft(t) == "@README.mds" and "Esc close" in t.lines[-1])
        t.send(ESC)
        is_draft(t,"@README.mds")
        m = sent(t,"reader",4)
        assert m["body"] == "@README.mds" and not m["mentions"]
        # Esc closes it for that @ only, then leaves the Chat. The draft and
        # its selection are there on the way back.
        choose(t,"@read","@README.md")
        t.send(ESC)
        t.check(lambda t: not rows(t))
        t.send("me","@readme")
        assert not rows(t)
        choose(t," @chat","@src/tui/Chat.ts")
        t.send("\r")
        t.send(ESC,"Fleet")
        chat(t,"reader")
        is_draft(t,"@readme @src/tui/Chat.ts")
        assert picks(sent(t,"reader",5)) == [("file","src/tui/Chat.ts")]
        # Nothing is accepted or sent while the answer is on its way.
        hold.touch()
        t.send("@chat","Searching")
        t.send("\r\r")
        t.pump(.3)
        assert draft(t) == "@chat" and len(messages("reader")) == 5
        hold.unlink()
        t.check(lambda t: chosen(t) == "@src/tui/Chat.ts")
        t.send("zzz")
        t.check(lambda t: not rows(t) and "Searching" not in t.text)
        t.send("\r")
        t.pump(.4)
        assert len(messages("reader")) == 5
        assert not sent(t,"reader",6)["mentions"]
        # The list never hides the choice in a short pane, and rows under it
        # stay unread.
        t.resize(40,9)
        for i in range(4):
            note = run("send","human",f"under {i}",actor=reader)
        until(lambda: read("show",note)["state"] == "Done")
        t.send("@")
        t.check(lambda t: rows(t) and "Searching" not in t.text)
        note = run("send","human","covered",actor=reader)
        t.pump(.8)
        assert "covered" not in t.text and read("show",note)["state"] == "Queued", t.text
        t.send(UP)
        t.check(lambda t: chosen(t).endswith(last[-5:]))
        t.send(ESC,"covered")
        until(lambda: read("show",note)["state"] == "Done")
        for h in (4,3,2,6):
            t.resize(24,h)
            t.pump(.3)
            t.send(BACK+"@")
            t.pump(.5)
        t.check(lambda t: chosen(t))
        t.send(ESC)
        t.resize(80,20)
        t.pump(.3)
        t.send(BACK)
        is_draft(t,"")
        # Answers are text alone.
        q = run("ask","which",actor=reader)
        t.expect("Answer "+q)
        t.send("@README","@README")
        t.pump(.5)
        assert not rows(t)
        t.send("\r")
        until(lambda: read("show",q)["reply"] == "@README")
        t.send(ESC,"Fleet")


def skills():
    fixture = Path(__file__).parent/"bin/pi"
    program(home/"bin/pi",f"""import json, os, sys
if "--session" in sys.argv: os.execv({str(fixture)!r}, [{str(fixture)!r}, *sys.argv[1:]])
found = [("tdd","Write the test first"),("diagnosing-bugs","Find why src/tui broke"),("chat-help","Talk")]
for line in sys.stdin:
    ask = json.loads(line)
    data = dict(commands=[dict(name="skill:"+n, source="skill", description=d) for n,d in found]+[
        dict(name="skill:twin", source="skill", description="Same", sourceInfo=dict(path="/"+n+"/SKILL.md")) for n in ("one","two")]+[
        dict(name="skill:"+n, source="skill", description=d, sourceInfo=dict(path="/"+n+"/file.md")) for n,d in (("bare",""),("told","Says so"))])
    print(json.dumps(dict(type="response", id=ask["id"], success=True, data=data)), flush=True)
""")
    (config/"roles").mkdir(exist_ok=True)
    (config/"roles/skilled.toml").write_text(f"harness='pi'\n[launch.env]\nPATH={str(home/'bin')+':'+os.environ['PATH']!r}\n")
    run("new","skilled","--role","skilled")
    with Tui(cwd=project) as t:
        t.expect("skilled")
        chat(t,"skilled")
        t.send("Use @","Write the test first")
        assert rows(t)[0] == "@tdd" and " skill" in t.text
        choose(t,"diag","@diagnosing-bugs")
        t.send("\r")
        is_draft(t,"Use @diagnosing-bugs")
        choose(t,"on @chat","@chat-help")
        t.check(lambda t: rows(t) == ["@chat-help","@src/tui/Chat.ts"])
        t.send(DOWN+"\r")
        is_draft(t,"Use @diagnosing-bugs on @src/tui/Chat.ts")
        t.send("not @tdd ","not @tdd")
        m = sent(t,"skilled",1)
        assert picks(m) == [("skill","diagnosing-bugs"),("file","src/tui/Chat.ts")]
        assert m["mentions"][0]["harness"] == "pi" and m["body"].endswith(" not @tdd ")
        # A skill's file stands in for a missing description only.
        choose(t,"@bare","@bare")
        t.expect("/bare/file.md")
        t.send(BACK*4)
        choose(t,"told","@told")
        t.expect("Says so")
        assert "/told/file.md" not in t.text
        t.send(BACK*5)
        is_draft(t,"")
        # One name twice shows whose file it is, and the Message keeps it.
        choose(t,"@twin","@twin")
        t.check(lambda t: "/one/SKILL.md" in t.text and "/two/SKILL.md" in t.text)
        t.send(DOWN)
        t.check(lambda t: any(line.startswith("› ") and "/two/" in line for line in listed(t)))
        t.send("\r")
        is_draft(t,"@twin")
        assert sent(t,"skilled",2)["mentions"][0]["path"] == "/two/SKILL.md"
        t.send(ESC,"Fleet")


def slash():
    (config/"config.toml").write_text('[layouts]\ntab="capture"\n')
    program(config/"capture",f"""import os, pathlib, sys
part = pathlib.Path({str(home/"part")!r})
part.write_text(sys.stdin.read())
os.replace(part,{str(home/"attached")!r})
sys.exit(3)
""")
    reader = read("new","reader")["id"]
    plain = read("new","plain","-H","none")["id"]
    with Tui(cwd=project) as t:
        t.expect("reader")
        chat(t,"plain")
        t.send("/","Keyboard shortcuts")
        assert [r.split()[0] for r in rows(t)] == ["/keys","/settings","/attach"], t.text
        t.send("s\t","› /settings▏")
        assert "Enter run" in t.text and not messages("plain")
        t.send("\r","Settings")
        t.dismiss(ESC)
        is_draft(t,"")
        t.send("\x1a")
        t.check(lambda t: draft(t) == "/settings")
        t.send("\x1a\x1a\x1a")
        is_draft(t,"")
        # A name that was only begun, or isn't Regent's, is the harness's.
        t.send("/k","/keys")
        assert sent(t,"plain",1)["body"] == "/k"
        t.send("/compact now","/compact now")
        assert sent(t,"plain",2)["body"] == "/compact now"
        # A moved choice and a click both run it.
        t.send("/"+DOWN+UP+"\r","Chat keys")
        t.dismiss(ESC)
        is_draft(t,"")
        t.send("/","Keyboard shortcuts")
        t.click(4,next(i for i,line in enumerate(t.lines) if "/keys" in line))
        t.expect("Chat keys")
        t.dismiss(ESC)
        is_draft(t,"")
        t.send("/ke","Keyboard shortcuts")
        t.send(ESC)
        is_draft(t,"/ke")
        t.send(BACK*3)
        is_draft(t,"")
        q = run("ask","how",actor=plain)
        t.expect("Answer "+q)
        t.send("/attach","/attach")
        assert not rows(t)
        t.send("\r")
        until(lambda: read("show",q)["reply"] == "/attach")
        t.send(ESC,"Fleet")
        chat(t,"reader")
        t.send("/attach\r")
        until(lambda: (home/"attached").exists())
        assert not messages("reader")
        assert "reader" in (home/"attached").read_text()
        is_draft(t,"")
        # Nothing to attach to, and nothing to send it to either.
        (home/"attached").unlink()
        until(lambda: read("show",reader)["layout_failure"])  # the capture's exit, after its file
        run("archive",reader)
        t.expect("Thread unavailable")
        t.send("/attach\r")
        t.pump(.5)
        run("unarchive",reader)
        t.check(lambda t: draft(t) == "/attach")
        assert not messages("reader") and not (home/"attached").exists()
        t.send(ESC)
        t.check(lambda t: not rows(t))
        t.send(ESC,"Fleet")


def retry():
    """The first response is lost after the commit, the second send refused."""
    run("new","reader","-H","none")
    endpoint = (home/"endpoint").read_text() if (home/"endpoint").exists() else str(home/"api.sock")
    done = threading.Event()
    attempts = []

    def frame(conn):
        data = b""
        while not data.endswith(b"\n"):
            data += conn.recv(65536) or b"\n"
        return data

    def forward(proxy):
        while not done.is_set():
            try:
                client, _ = proxy.accept()
            except socket.timeout:
                continue
            with client:
                request = frame(client)
                command = json.loads(request)
                send = command["words"][0] == "send"
                if send:
                    attempts.append(command)
                    if len(attempts) == 3:
                        client.sendall(b'{"code":2,"error":"explicit rejection"}\n')
                        continue
                with socket.socket(socket.AF_UNIX) as server:
                    server.connect(endpoint)
                    server.sendall(request)
                    reply = frame(server)
                if not send or len(attempts) != 1:
                    client.sendall(reply)

    with tempfile.TemporaryDirectory(dir="/tmp",prefix="rgt-pick-") as second, socket.socket(socket.AF_UNIX) as proxy:
        proxy.bind(str(Path(second)/"api.sock"))
        proxy.listen()
        proxy.settimeout(.1)
        worker = threading.Thread(target=forward,args=(proxy,),daemon=True)
        worker.start()
        try:
            with Tui(cwd=project,REGENT_HOME=second) as t:
                t.expect("reader")
                chat(t,"reader")
                choose(t,"@chat","@src/tui/Chat.ts")
                t.send("\r")
                is_draft(t,"@src/tui/Chat.ts")
                t.send("\r","Delivery unknown")
                t.send("\x12","Sent")
                assert attempts[0] == attempts[1] and attempts[0]["mentions"]
                choose(t,"@read","@README.md")
                t.send("\r")
                is_draft(t,"@README.md")
                t.send("\r","explicit rejection")
                t.send(UP)
                is_draft(t,"@README.md")
                t.send("please\r","Sent")
                until(lambda: len(attempts) == 4)
                assert attempts[3]["id"] != attempts[2]["id"]
                t.send(ESC,"Fleet")
        finally:
            done.set()
            worker.join(timeout=2)
    got = messages("reader")
    assert [picks(m) for m in got] == [[("file","src/tui/Chat.ts")],[("file","README.md")]], got
    assert got[1]["body"] == "@README.md please"


globals()[sys.argv[1]]()
