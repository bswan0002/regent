"""Default and fuzzy command sets stay stable as other clients make changes."""
from scratch import home, read, run, until
from terminal import Tui


def group(t, title):
    """The rows below a group's title, to the next blank row."""
    rows = t.box()
    assert rows.count(title) < 2, t.text
    if title not in rows:
        return [""]
    rows = rows[rows.index(title)+1:]
    return rows[:rows.index("")] if "" in rows else rows


def framed(t):
    """The dialog stands clear of the last row, and every shortcut ends at its right edge."""
    t.check(lambda t: t.edges() and t.box()[-1].endswith("Esc close"))
    left, top, right, bottom = t.edges()
    assert right - left == 63 and 0 < top < bottom < t.h - 1, t.text
    rows = t.box()
    keys = [row for row in rows if row.startswith(("Open ","Chat ","Menu ","Archive")) and not row.endswith("directory")]
    assert keys and all(len(row) == 60 and row[-3:-1] == "  " for row in keys), t.text
    for title in ["Waiting for you","Recent","Commands"]:
        assert rows.count(title) <= 1, t.text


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
    framed(t)
    assert "All projects" not in t.text
    t.send("ctplr")
    t.check(lambda t: group(t,"Threads") == ["○ caterpillar"])
    t.send("\r")
    t.check(lambda t: "caterpillar" in t.lines[0] and not t.box())
    t.send("\x1b","Fleet")
    t.check(lambda s: s.lines[29].endswith("ctrl+p commands"))
    t.click(t.lines[29].index("ctrl+p"),29)
    t.expect("Recent")
    t.send("untouchable","No matches")
    t.send("\t","All projects")
    t.check(lambda t: any(row.startswith("○ untouchable") and row.endswith("two") for row in t.box()))
    t.dismiss("\x10")
    t.send("\x10>ctplr","Move Thread")
    assert "Recent" not in t.box() and "Threads" not in t.box()
    t.send("\x15>inbox")
    t.check(lambda t: group(t,"Commands")[0].startswith("Open Inbox"))
    t.send("\r","Inbox clear")
    t.send("\x10")
    t.check(lambda t: t.box() and "Recent" in t.box())
    # What starts to wait is offered above the list, which stays where it is.
    original = t.box()
    mid = run("send","human","time to review",actor=lead)
    t.expect("Show 1 new result")
    assert [row for row in t.box() if "Show 1 new" not in row] == [row for i,row in enumerate(original) if i != 1]
    t.click(*t.at("Show 1 new"))
    t.check(lambda t: "Waiting for you" in t.box() and group(t,"Waiting for you")[0].startswith("○ lead"))
    t.send("\x1b","time to review")
    # A click beside the dialog closes it, and does nothing to what is under the pointer.
    t.send("\x10","Recent")
    t.click(2,2)
    t.check(lambda t: not t.box() and "time to review" in t.text)
    t.send("i","Fleet")
    t.send("\x10ctplr")
    t.check(lambda t: group(t,"Threads") == ["○ caterpillar"])
    run("archive",child)
    new = read("new","caterpillar","--parent",lead,"-H","none")["id"]
    t.send("\r","Thread no longer available")
    t.dismiss("\x1b")
    assert not read("show",new)["archived"]
    t.send("\x10>kbshtc","Keyboard shortcuts")
    t.send("\r","Fleet keys")
    t.dismiss("?")

# In a wide, shallow pane the dialog stays bounded over Fleet and Chat, filtered or not.
with Tui(cwd=p,cols=178,rows=16) as t:
    t.expect("caterpillar")
    for screen in ["Fleet","Message"]:
        t.send("\x10","Find a Thread")
        framed(t)
        assert screen in t.text, t.text
        t.send("inbox")
        t.check(lambda t: group(t,"Commands")[0].startswith("Open Inbox"))
        framed(t)
        t.dismiss("\x1b")
        if screen == "Fleet":
            t.send("C","Message")
    t.send("\x1b","Fleet  Inbox")
