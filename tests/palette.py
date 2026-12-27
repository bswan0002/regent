"""Default and fuzzy command sets stay stable as other clients make changes."""
from scratch import home, read, run, until
from terminal import Tui

p = home/"one"
q = home/"two"
for root in [p,q]:
    root.mkdir()
    run("project","add",str(root))
lead = read("new","lead","-H","none",cwd=p)["id"]
child = read("new","caterpillar","--parent",lead,"-H","none")["id"]
outside = read("new","untouchable","-H","none",cwd=q)["id"]
with Tui("--all",cwd=p,rows=30) as t:
    t.expect("caterpillar")
    t.send(" ","lead +1")
    t.send("\x10","Open Inbox")
    assert "All projects" not in t.lines[1]
    t.send("ctplr","caterpillar")
    t.send("\r")
    t.check(lambda s: "caterpillar" in s.lines[0] and "Search" not in s.text)
    t.send("\x1b","Fleet")
    t.check(lambda s: s.lines[29].endswith("ctrl+p commands"))
    t.click(t.lines[29].index("ctrl+p"),29)
    t.expect("Recent")
    t.send("untouchable","No matches")
    t.send("\t","untouchable    two")
    t.send("\x10","Fleet")
    t.send("\x10>ctplr","Move Thread")
    assert "Recent" not in t.text and "Threads    caterpillar" not in t.text
    t.send("\x15>inbox","Open Inbox")
    t.send("\r","Inbox clear")
    t.send("\x10","Recent")
    original = t.lines[2:5]
    mid = run("send","human","time to review",actor=lead)
    t.expect("Show 1 new")
    assert t.lines[2:5] == original
    index = next(i for i,row in enumerate(t.lines) if "Show 1 new" in row)
    t.click(6,index)
    t.expect("Waiting    lead")
    t.send("\x1b","time to review")
    t.send("i","Fleet")
    t.send("\x10ctplr","caterpillar")
    run("archive",child)
    new = read("new","caterpillar","--parent",lead,"-H","none")["id"]
    t.send("\r","Thread no longer available")
    t.send("\x1b","Fleet")
    assert not read("show",new)["archived"]
    t.send("\x10>kbshtc","Keyboard shortcuts")
    t.send("\r","Fleet keys")
    t.send("?","Fleet")
