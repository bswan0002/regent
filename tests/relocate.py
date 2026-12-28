"""Two terminal clients and the CLI share one tree. Each uses stable ids."""
from scratch import home, read, relay, run, until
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
    t.expect("release drop")


with Tui("--all","--ascii") as left, Tui("--project","team","--ascii") as right:
    left.expect("cross")
    right.expect("third")
    a,b = row(left,"first"),row(left,"second")
    drag(left,a,b)
    left.mouse(7,b,release=True)
    order("second","first","third")
    right.check(lambda t: "second" in t.lines[3])
    left.check(lambda t: "second" in t.lines[3])
    # A reorder across projects is invalid even if the other row is a root.
    b = row(left,"cross")
    drag(left,row(left,"first"),b)
    left.expect("same project")
    left.mouse(8,b,release=True)
    order("second","first","third")
    right.send("gjjM", "Move first")
    right.send("l", "inside second, last")
    right.send("\r","[ Cancel ]")
    right.send("\r","Move cancelled")
    parent("first","")
    right.send("Ml\r","[ Cancel ]")
    right.send("\x1b[C\r","Moved first")
    parent("first","second")
    left.check(lambda t:"` . first" in t.lines[4])
    left.send("gj ","second +1")
    # Holding a drag over a folded row unfolds it.
    drag(left,row(left,"third"),row(left,"second"))
    left.send("\t","inside second, last")
    left.expect("first")
    left.mouse(7,3,release=True)
    left.expect("[ Cancel ]")
    left.send("l\r","Moved third")
    parent("third","second")
    order("second","first","third")
    # A parent may not be dropped inside a descendant.
    drag(left,3,4)
    left.send("\t","descendant")
    left.mouse(8,4,release=True)
    left.expect("descendant")
    parent("second","")
    # A concurrent move while the confirmation is visible must not be undone.
    right.send("gjjMh\r","[ Cancel ]")
    run("set",ids["first"],"--parent",ids["third"])
    right.check(lambda t: "third" in t.lines[4])
    right.send("l\r","Tree changed")
    parent("first","third")
    assert "has moved" in run("set",ids["first"],"--from-parent="+ids["second"],"--no-parent",fail=True)
    right.send("gjjjMh\r","[ Cancel ]")
    right.send("l\r","Moved first")
    parent("first","second")
    right.send("Mgj\x1b","Move cancelled")
    parent("first","second")
    # Going last is explicit, even with an unchanged parent.
    left.check(lambda t: "+ . third" in t.lines[4] and "` . first" in t.lines[5])
    left.send("gjjMG","to the project root, last")
    left.send("\r","[ Cancel ]")
    left.send("l\r","Moved third")
    parent("third","")
    order("second","first","third")
    # While it asks about a move, the palette stays shut, and a click beside the answers does nothing.
    left.send("gjjMh\r","[ Cancel ]")
    left.click(left.w-5,left.h-1)
    left.expect("Move cancelled")
    left.check(lambda t: not t.box())
    left.send("gjjMh\r","[ Cancel ]")
    x,y = left.at("[ Cancel ]")
    left.click(x+30,y)
    left.click(x+2,y-2)
    left.settle()
    left.resize(16,12)
    left.check(lambda t: "[ Cancel ]" in t.text and "Move ]" not in t.text)
    left.click(14,left.at("[ Cancel ]")[1])
    left.send("l","[ Move ]")
    left.resize(32,4)
    left.check(lambda t: "[ Cancel ]" in t.lines[-1] and "[ Move ]" in t.lines[-1])
    left.resize(104,24)
    left.check(lambda t: "[ Cancel ]" in t.text and "[ Move ]" in t.text)
    # Move is chosen, but Enter answers nothing while there is no room to draw the question.
    left.resize(104,2)
    left.expect("enlarge to go on")
    left.send("\r")
    left.settle()
    left.resize(104,24)
    left.check(lambda t: "[ Cancel ]" in t.text and "[ Move ]" in t.text)
    left.dismiss("\x1b")
    # The button came up in another window, so what comes next is no drop.
    drag(left,3,5)
    left.mouse(9,4,35)
    left.check(lambda t: "release drop" not in t.text and "Move cancelled" in t.text)
    left.mouse(9,5,release=True)
    parent("first","second")
    # The question to archive names what goes. When that changes, `y` asks again.
    leaf = read("new","leaf","--project","team","-H","none")["id"]
    left.expect("leaf")
    left.send("Gkk")
    left.check(lambda t: any(line.startswith("> . leaf") for line in t.lines))
    left.send("X","Archive leaf?")
    run("set",ids["third"],"--parent",leaf)
    left.send("yy","Archive leaf and the Thread below it?")
    # What is typed until just after a changed question is drawn is dropped, so `n` may need another press.
    left.check(lambda t: left.send("n") or "Archive leaf" not in t.text)
    left.send("X","Archive leaf and the Thread below it?")
    # Another one in its place is another question, though it reads the same.
    run("set",ids["third"],"--no-parent")
    run("set",ids["first"],"--parent",leaf)
    left.send("y")
    left.check(lambda t: "` . first" in t.lines[5] and "Archive leaf and" in t.text)
    # So is one that names another Thread, and one that the screen has no room to draw.
    run("rename",leaf,"twig")
    left.check(lambda t: ". twig" in t.lines[4])
    left.send("y","Archive twig and the Thread below it?")
    left.resize(80,2)
    left.expect("Regent")
    left.send("y")
    left.settle()
    left.resize(104,24)
    left.expect("Archive twig and the Thread below it?")
    assert not any(read("show",id)["archived"] for id in [leaf,ids["first"],ids["third"]])
    left.send("n")
    left.check(lambda t: "Archive twig" not in t.text)
    run("set",ids["first"],"--parent",ids["second"])
    run("archive",leaf)
    for i in range(24):
        run("new",f"more{i}","--project","team","-H","none")
    left.expect("more0")
    drag(left,3,19)
    left.check(lambda t:"more18" in t.text)
    left.send("\x1b","Move cancelled")
    left.expect("second")
    parent("first","second")
    assert read("show",outside)["parent"] == ""

# Another client moves a Thread after the last frame and before the archive reaches the daemon.
top = read("new","top","--project","team","-H","none")["id"]
below = read("new","below","--project","team","-H","none","--parent",top)["id"]
seen = []


def move_first(call, forward):
    if call["words"][0] == "archive":
        if not seen:
            run("set",ids["third"],"--parent",top)
            t.send("y")
        seen.append(call)
    return forward()


with relay(move_first) as through, Tui("--project","team","--ascii",REGENT_HOME=through) as t:
    t.expect("more0")
    t.send("G")
    t.check(lambda t: any(line.startswith("> ` . below") for line in t.lines))
    t.send("kX","Archive top and the Thread below it?")
    t.send("y","Changed. Archive top and the 2 Threads below it?")
    # The `y` typed while the daemon answered was to the first question. What is typed until just after
    # the client has drawn the new one is dropped too, so `n` may need another press.
    t.check(lambda t: t.send("n") or "Archive top" not in t.text)
    assert len(seen) == 1 and not any(read("show",id)["archived"] for id in [top,below,ids["third"]])
    t.send("X","Archive top and the 2 Threads below it?")
    t.send("y")
    until(lambda: all(read("show",id)["archived"] for id in [top,below,ids["third"]]))
    t.check(lambda t: "Archive top" not in t.text)
    assert len(seen) == 2
