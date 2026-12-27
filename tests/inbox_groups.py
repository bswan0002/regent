"""The Inbox lists what only the user can answer, then the problems, under titles with their
counts, and opens at what the selected Thread has waited with longest."""
from scratch import home, read, run, until
from terminal import Tui

lead = read("new", "lead", "-H", "none")["id"]
quiet = read("new", "quiet", "-H", "none")["id"]
other = read("new", "other", "-H", "none")["id"]
run("new", "limited", "-H", "none", "--wake-budget", "1")
story = run("send", "human", "the oldest from lead", actor=lead)
asked = run("ask", "which way?", actor=lead)
run("ask", "asked by other", actor=other)
run("send", "limited", "first", actor=lead)
run("next", "limited")
run("settle", "limited", data="ok")
run("send", "limited", "too much", actor=lead)
until(lambda: len(read("_inbox")["items"]) == 4)


def y(t, text):
    return next(i for i, line in enumerate(t.lines) if i and text in line.split("│")[0])


def on(t, text):
    """Whether the selected row is the one with `text`."""
    return any(line.startswith("▌") and text in line.split("│")[0] for line in t.lines)


def pick(t, name):
    """Move to a Thread in the tree. A click would open its Chat."""
    t.send("g")
    t.check(lambda s: on(s, "Unscoped"))
    for _ in range(6):
        t.pump(.1)
        if on(t, f" {name}"):
            return
        t.send("j")
    t.check(lambda s: on(s, f" {name}"))


with Tui(cols=130, rows=24, cwd=home) as t:
    t.expect("limited")
    # The question is listed first, but the Message has waited longer.
    pick(t, "lead")
    t.send("i")
    t.check(lambda s: on(s, "the oldest from lead"))
    rows = [line.split("│")[0].strip() for line in t.lines[2:-2] if line.split("│")[0].strip()]
    assert rows[0].startswith("For you · 3 · ") and rows[4].startswith("Problems · 1"), rows
    assert ["which way?" in rows[1], "asked by other" in rows[2], "the oldest from lead" in rows[3]] == [True] * 3, rows
    assert rows[1].startswith("?") and rows[3].startswith("▌ »•") and "⏸" in rows[5], rows
    # A blank row parts the groups while everything fits.
    assert not t.lines[y(t, "Problems · 1") - 1].split("│")[0].strip(), t.text
    # Each age ends at the same column, beside the details.
    assert len({len(line.split("│")[0].rstrip()) for line in t.lines[3:6]}) == 1, t.text
    # Nobody has rested on the problem or either question.
    assert rows[0] == "For you · 3 · 3 new" and rows[4] == "Problems · 1 · 1 new", rows

    # A title is no item: keys pass it, and it takes no click and no tint.
    t.send("j")
    t.check(lambda s: on(s, "limited"))
    t.check(lambda s: any(line.split("│")[0].strip() == "Problems · 1" for line in s.lines))
    assert "For you · 3 · 3 new" in t.text, t.text
    tint, at = b"48;2;35;39;46", len(t.raw)
    t.mouse(3, y(t, "Problems"), 35)
    t.click(3, y(t, "Problems"))
    t.pump(.4)
    assert on(t, "limited") and tint not in t.raw[at:], t.text
    t.send("k")
    t.check(lambda s: on(s, "the oldest from lead"))
    t.send("g")
    t.check(lambda s: on(s, "which way?"))
    t.check(lambda s: "For you · 3 · 2 new" in s.text)
    t.send("k")
    t.pump(.3)
    assert on(t, "which way?"), t.text

    # Tab does as i does. From a Thread with nothing open, the Inbox keeps its place,
    # and so it does for a click on its tab.
    t.send("\t")
    t.check(lambda s: " quiet" in s.text)
    pick(t, "other")
    t.send("\t")
    t.check(lambda s: on(s, "asked by other"))
    t.send("i")
    t.check(lambda s: " quiet" in s.text)
    pick(t, "quiet")
    t.send("i")
    t.check(lambda s: on(s, "asked by other"))
    t.send("i")
    t.check(lambda s: " quiet" in s.text)
    pick(t, "lead")
    t.click(t.lines[0].index("Inbox"), 0)
    t.check(lambda s: on(s, "asked by other"))

    # Reading takes the Message out of its group, and `a` lists it in its own.
    t.send("i")
    t.check(lambda s: " quiet" in s.text)
    pick(t, "lead")
    t.send("i")
    t.check(lambda s: on(s, "the oldest from lead"))
    t.send("x")
    until(lambda: read("show", story)["state"] != "Queued")
    t.check(lambda s: "For you · 2" in s.text and "the oldest from lead" not in s.text)
    t.send("a")
    t.check(lambda s: y(s, "Read · 1") < y(s, "the oldest from lead"))
    # What was read is not open, so i now goes to the question.
    t.send("i")
    t.check(lambda s: " quiet" in s.text)
    pick(t, "lead")
    t.send("i")
    t.check(lambda s: on(s, "which way?"))

    # A narrow list keeps the names, and a short one shows a title with its first item.
    t.resize(24, 12)
    t.check(lambda s: any(line.startswith("▌ ?") and "lead" in line for line in s.lines))
    # The app reads G at the old height. The selection stays in sight when the height shrinks.
    t.send("G")
    t.check(lambda s: any(line.startswith("▌ »") for line in s.lines))
    t.resize(80, 7)
    t.check(lambda s: on(s, "the oldest from lead"))
    t.send("g")
    t.check(lambda s: on(s, "which way?") and s.lines[1].startswith(" For you · 2"))

with Tui("--ascii", cols=100, rows=20, cwd=home) as t:
    t.expect("limited")
    t.send("i", "For you - 2")
    assert not any(ord(c) > 127 for line in t.lines[1:8] for c in line), t.text
