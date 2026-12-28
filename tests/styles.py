"""The fixture keeps how each cell is drawn, and the Fleet's hierarchy shows in it."""
import sys
from types import SimpleNamespace
from frames import Frame, change, differing, main
from scratch import home, read, run
from terminal import Style, Tui

plain = Style()
for codes, style in [
    ("1;2;3;4;7", Style(bold=True, dim=True, italic=True, underline=True, reverse=True)),
    ("31;102", Style(fg=1, bg=10)),
    ("38;5;208;48;2;1;2;3;1", Style(fg=208, bg=(1, 2, 3), bold=True)),
    ("38:2::4:5:6;48:5:7;4:3", Style(fg=(4, 5, 6), bg=7, underline=True)),
    ("1;31;0;2", Style(dim=True)),
    ("1;31;", plain),
]:
    assert plain.then(codes) == style, (codes, plain.then(codes))
every = Style(3, 4, True, True, True, True, True)
for codes, style in [("22;23;24;27;39;49", plain), ("4:0", every._replace(underline=False)), ("", plain), ("5;58", every)]:
    assert every.then(codes) == style, (codes, every.then(codes))

run("new", "lead", "-H", "none")
kid = read("new", "kid", "--parent", "lead", "-H", "none")["id"]
run("send", "human", "look at this", actor=kid)
with Tui(cols=130, rows=16, cwd=home) as t:
    t.expect("1 new")
    t.rest()
    lead, kid = t.at("○ lead")[1], t.at("○ kid")[1]
    tint = t.style(1, lead).bg
    assert t.lines[lead].startswith("▌") and isinstance(tint, tuple), t.text
    # The tint covers the gaps of the selected row and no other row.
    list_width = t.lines[lead].index("│")
    assert {t.style(x, lead).bg for x in range(1, list_width)} == {tint}, t.text
    assert {t.style(x, kid).bg for x in range(list_width)} == {None}, t.text
    title = t.lines[0].index("Regent")
    rule = t.style(0, 1)
    assert t.style(title, 0).bold and not rule.bold and rule.fg == 8, (t.style(title, 0), rule)
    # A frame that is kept is the frame. A tint that is off by one in one cell is a change, and no other cell is.
    about = dict(scene="fleet", keys=["j"], args=["--all"])
    Frame(t.cells, t.styles, about).save(home / "frame.json")
    kept = Frame.load(home / "frame.json")
    assert kept.text == t.text and change(kept, t) == "" and str(kept) == "fleet at 130x16, `regent tui --all`, keys 'j'"
    red, green, blue = tint
    t.parse(f"\x1b[{lead+1};3H\x1b[48;2;{red};{green};{blue+1}m{t.cells[lead][2]}\x1b[0m".encode())
    assert t.text == kept.text and differing(kept, t) == [(2, lead)], differing(kept, t)
    assert f"bg {tint} -> {(red, green, blue+1)}" in change(kept, t), change(kept, t)
    # The report says so when the other build failed, also where no cell differs.
    after, before, report = home / "after", home / "before", home / "report"
    for folder in (after, before, report):
        folder.mkdir()
    about["ready"] = "kid"
    Frame(kept.cells, kept.styles, dict(about, missed=False)).save(after / "fleet-130x16.json")
    Frame(kept.cells, kept.styles, dict(about, missed=True)).save(before / "fleet-130x16.json")
    (before / "failed").touch()
    drawn = []
    sys.modules["picture"] = SimpleNamespace(draw=lambda frame, path, only=None: (path.touch(), drawn.append(path.name)))
    assert main(report, before, after) == 0 and drawn == ["fleet-130x16.png"], drawn
    said = (report / "report.txt").read_text()
    assert "0 of 1 frames differ" in said and "never showed /kid/" in said and "stopped before the end" in said, said
    # The scene that this build did not show fails, and so does one that it has not.
    assert main(report, after, before) == 1
    Frame(kept.cells, kept.styles, dict(about, missed=False)).save(before / "inbox-130x16.json")
    assert main(report, before, after) == 1 and "only the other build has inbox-130x16" in (report / "report.txt").read_text()
    # What moves takes its style along, and what is erased has none.
    t.parse(b"\x1b[4;1H\x1b[K\x1b[7mmoved\x1b[0m")
    row = t.lines[3], t.styles[3]
    t.parse(b"\x1b[1;5r\x1b[S")
    assert (t.lines[2], t.styles[2]) == row and set(t.styles[4]) == {plain}
    t.parse(b"\x1b[3;1H\x1b[K")
    assert not t.lines[2] and set(t.styles[2]) == {plain}
    # Bytes can arrive in the middle of a sequence. A wide character hides what was under its half.
    t.parse(b"\x1b[3;1Hab\x1b[3;1H\x1b[1;3")
    t.parse("1m界\x1b[0mc".encode())
    assert t.lines[2] == "界 c" and t.styles[2][:3] == [Style(fg=1, bold=True)] * 2 + [plain]
    # It goes as a whole when something is drawn over either half.
    for column, shown in ((2, " Xc"), (1, "X c")):
        t.parse(f"\x1b[3;1H\x1b[4;41m界\x1b[3;{column}H\x1b[0mX".encode())
        assert t.lines[2] == shown and set(t.styles[2][:3]) == {plain}, (t.lines[2], t.styles[2][:3])
