"""Two terminal clients and the CLI share one tree. Each uses stable ids."""
from scratch import home, read, run, until
from terminal import Tui

for project in ["team", "other"]:
    path = home/project
    path.mkdir()
    run("project","add",str(path))
ids = {}
for name in ["first","second","third"]:
    ids[name] = read("new",name,"--project","team","-H","none")["id"]
outside = read("new","cross","--project","other","-H","none")["id"]


def order(*names):
    until(lambda:[t["name"] for t in read("list","--project","team")] == list(names))


def parent(name, expected):
    until(lambda:read("show",ids[name])["parent"] == ids.get(expected,""))


def row(t, name):
    return next(i for i,line in enumerate(t.lines) if i > 0 and name in line and "none" in line)


def drag(t, a, b):
    t.mouse(9,a)
    t.mouse(8,b,32)
    t.expect("Tab switch")


with Tui("--all","--ascii") as left, Tui("--project","team","--ascii") as right:
    left.expect("cross")
    right.expect("third")
    a,b = row(left,"first"),row(left,"second")
    drag(left,a,b)
    left.mouse(7,b,release=True)
    order("second","first","third")
    right.check(lambda t: "second" in t.lines[2])
    left.check(lambda t: "second" in t.lines[2])
    # A reorder across projects is invalid even if the other row is a root.
    b = row(left,"cross")
    drag(left,row(left,"first"),b)
    left.expect("same project")
    left.mouse(8,b,release=True)
    order("second","first","third")
    right.send("gjjM", "Move first")
    right.send("l", "last under second")
    right.send("\r","[Cancel]")
    right.send("\r","Move cancelled")
    parent("first","")
    right.send("Ml\r","[Cancel]")
    right.send("\x1b[C\r","Moved first")
    parent("first","second")
    left.check(lambda t:"-." in t.lines[2])
    left.send("gj ","[+1]")
    # Holding a drag over a folded row unfolds it.
    drag(left,row(left,"third"),row(left,"second"))
    left.send("\t","Reparent")
    left.expect("first")
    left.mouse(7,2,release=True)
    left.expect("[Cancel]")
    left.send("l\r","Moved third")
    parent("third","second")
    order("second","first","third")
    # A parent may not be dropped inside a descendant.
    drag(left,2,3)
    left.send("\t","descendant")
    left.mouse(8,3,release=True)
    left.expect("descendant")
    parent("second","")
    # A concurrent move while the confirmation is visible must not be undone.
    right.send("gjjMh\r","[Cancel]")
    run("set",ids["first"],"--parent",ids["third"])
    right.check(lambda t: "third" in t.lines[3])
    right.send("l\r","Tree changed")
    parent("first","third")
    assert "has moved" in run("set",ids["first"],"--from-parent="+ids["second"],"--no-parent",fail=True)
    right.send("gjjjMh\r","[Cancel]")
    right.send("l\r","Moved first")
    parent("first","second")
    right.send("Mgj\x1b","Move cancelled")
    parent("first","second")
    # Going last is explicit, even with an unchanged parent.
    left.check(lambda t: "third" in t.lines[3] and t.lines[4].index(". first") == t.lines[3].index(". third") if ". first" in t.lines[4] and ". third" in t.lines[3] else False)
    left.send("gjjMG","last under root")
    left.send("\r","[Cancel]")
    left.send("l\r","Moved third")
    parent("third","")
    order("second","first","third")
    for i in range(24):
        run("new",f"more{i}","--project","team","-H","none")
    left.expect("more0")
    drag(left,2,19)
    left.check(lambda t:"more18" in t.text)
    left.send("\x1b","Move cancelled")
    left.expect("second")
    parent("first","second")
    assert read("show",outside)["parent"] == ""
