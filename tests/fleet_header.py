"""The Fleet's first row and its marks for what is new: tabs that a click finds, counts of
what the user has yet to see, and Threads whose last turn was cut off."""
from scratch import home, read, run, until
from terminal import Tui

root = home / "work"
root.mkdir()
run("project", "add", str(root), "--name", "desk")
lead = read("new", "lead", "-H", "none", cwd=root)["id"]
kid = read("new", "kid", "--parent", lead, "-H", "none")["id"]
bot = read("new", "bot", cwd=root)["id"]


def row(t, name):
    return next((line for line in (each.split("│")[0] for each in t.lines[1:-1]) if f" {name}" in line), "")


def tab(t, label):
    """The first column of a tab, past a project that has its name."""
    return t.lines[0].index(label, t.lines[0].index("   Fleet"))


with Tui(cols=130, rows=26, cwd=root) as t:
    t.expect("kid")
    assert t.lines[0] == " Regent · desk   Fleet  Inbox", t.lines[0]

    # New marks the Thread, its project, the row that hides it and the tab.
    run("send", "human", "all done here", actor=kid)
    t.check(lambda s: "Fleet  Inbox 1 · 1 new" in s.lines[0] and "kid !1•" in row(s, "kid"))
    assert "desk  3  !1•" in t.text, t.text
    t.send("gj ", "lead +1 !1•")
    assert not row(t, "kid")
    t.send(" ")
    t.check(lambda s: row(s, "kid"))

    # A click takes the words of a tab and their counts, and nothing beside them.
    start, end = tab(t, "Inbox"), tab(t, "Inbox") + len("Inbox 1 · 1 new")
    for x in [2, start - 1, end, end + 5, 129]:
        t.click(x, 0)
    t.pump(.4)
    assert row(t, "kid"), t.text
    # Hover tints the same cells, in the same place.
    tint = b"48;2;35;39;46"
    at = len(t.raw)
    t.mouse(end, 0, 35)
    t.pump(.4)
    assert tint not in t.raw[at:]
    t.mouse(end - 1, 0, 35)
    t.check(lambda s: tint in s.raw[at:])
    t.click(end - 1, 0)
    t.expect("For you · 1 · 1 new")
    # A Message is new until it is read, however long it is looked at.
    t.pump(.8)
    t.pump(.8)
    assert "1 Message" in t.lines[0] and "Inbox 1 · 1 new" in t.lines[0], t.lines[0]
    t.send("x", "Inbox clear")
    t.check(lambda s: "new" not in s.lines[0])
    t.click(tab(t, "Fleet"), 0)
    t.check(lambda s: row(s, "kid"))

    # Resting on a question is seeing it. Its count stays and the news goes.
    first = run("ask", "which way?", actor=lead)
    t.check(lambda s: "Inbox 1 · 1 new" in s.lines[0])
    t.click(tab(t, "Inbox"), 0)
    t.expect("which way?")
    t.check(lambda s: s.lines[0].endswith("1 to answer"))
    t.send("j")
    t.check(lambda s: "Inbox 1  " in s.lines[0] and "new" not in s.lines[0])
    # The tab of the view that is open leaves it open.
    t.click(tab(t, "Inbox"), 0)
    t.pump(.3)
    assert "which way?" in t.text, t.text
    t.click(tab(t, "Fleet"), 0)
    t.check(lambda s: "lead !1" in row(s, "lead") and "•" not in s.text)
    # Another arrives, and one new among two is news again.
    second = run("ask", "and then?", actor=lead)
    t.check(lambda s: "Inbox 2 · 1 new" in s.lines[0] and "lead !2•" in row(s, "lead"))
    run("answer", first, "left")
    run("answer", second, "stop")
    t.check(lambda s: "Inbox 2" not in s.lines[0] and "Inbox 1" not in s.lines[0])

    # A stopped turn stays cut off, and is counted, until a later one ends.
    run("send", bot, "sh: sleep 30")
    t.check(lambda s: "● 1 working" in s.lines[0] and "● bot" in s.text)
    run("stop", bot)
    t.check(lambda s: "◌ 1 cut off" in s.lines[0] and "◌ bot" in s.text)
    until(lambda: not read("show", bot)["run"])
    assert "◌ bot" in t.text and "◌ 1 cut off" in t.lines[0], t.text
    run("send", bot, "go on", "--wait")
    t.check(lambda s: "○ bot" in s.text and "cut off" not in s.lines[0])

    # The news gives way first, then the words. The tabs still work.
    run("ask", "still there?", actor=lead)
    run("send", bot, "sh: sleep 30")
    t.check(lambda s: "1 new" in s.lines[0] and "● 1 working" in s.lines[0])
    t.resize(48, 20)
    t.check(lambda s: s.lines[0].startswith(" Regent · desk   Fleet  Inbox 1 · 1 new") and s.lines[0].endswith("●1"))
    t.resize(40, 20)
    t.check(lambda s: s.lines[0].startswith(" Regent · desk   Fleet  Inbox 1  ") and s.lines[0].endswith("●1"))
    t.click(tab(t, "Inbox") + 6, 0)
    t.expect("For you · 1")

with Tui("--ascii", cols=130, rows=20, cwd=root) as t:
    t.check(lambda s: "Inbox 1 - 1 new" in s.lines[0] and "* 1 working" in s.lines[0] and "lead !1*" in s.text)
    t.click(tab(t, "Inbox"), 0)
    t.expect("For you - 1")
run("stop", bot)
