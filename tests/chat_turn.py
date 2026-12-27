"""How Chat shows a busy Claude turn, at four sizes: a line per tool, a gap per turn, no Message twice."""
from base64 import b64encode
import json
from scratch import home, read, run, until
from terminal import Tui

ESC = "\x1b"
note = "The list drops its **last** item."
long = "echo start; "+"printf 'x' >> /private/tmp/scratch/out; "*40
steps = [
    dict(text="Reading first."),
    dict(tool="Read",input=dict(file_path=str(home/"src/list.ts"))),
    dict(tool="Bash",input=dict(command=long,timeout=400000,description="Fill the scratch file")),
    dict(tool="mcp__regent__regent_threads"),
    dict(tool="mcp__regent__regent_send",input=dict(to="human",body=note),
         # A real call is on record well before it runs.
         sh=f'until "$REGENT_CLI" history bot --limit 100 | grep -q regent_send; do sleep .05; done; "$REGENT_CLI" send human "{note}"'),
    dict(text="Two steps:\n\n- one\n- two\n\n| File | Risk |\n|---|---|\n| list.ts | low |"),
    dict(tool="Bash",input=dict(command=f"cd {home} && npm test\nexit 1",timeout=400000),error=True),
    dict(tool="Bash",input=dict(command="npm test",description="Run the tests again"),open=True),
]
(home/"calls").write_text(json.dumps(steps))
run("new","bot")
run("send","bot","Go: scripted fixture")
until(lambda: sum(e["event"] == "tool" for e in read("history","bot","--limit","100")["rows"]) == 6)


def body(t):
    """What the conversation says, without the margin."""
    margin = 2 if t.w >= 50 else 1
    return [line[margin:] for line in t.lines[2:]]


for cols, rows in [(178,50),(100,40),(178,16),(48,24)]:
    with Tui(cols=cols,rows=rows,cwd=home) as t:
        t.expect("bot")
        t.send("jC","Message")
        t.expect("Run the tests again")
        t.check(lambda t: "↳" in t.text)
        lines = body(t)
        # Raw input never shows, nor the same call beside the state.
        for raw in ["{","timeout","file_path","mcp__","printf"]:
            assert raw not in t.text, (raw,t.text)
        assert "  ↳ Bash  npm test  ✗ failed" in lines, t.text
        assert "  ↳ Bash  Run the tests again  ◌ running" in lines, t.text
        assert t.text.count("Run the tests again") == 1
        working = next(i for i,line in enumerate(lines) if line.endswith(" Working"))
        assert not lines[working-1] and lines[working+1].startswith("Message ─"), t.text
        assert lines[working+2].startswith("› ") and set(lines[working+3]) == {"─"}, t.text
        if rows >= 40:
            assert t.text.count("The list drops its last item.") == 1 and "regent_send" not in t.text, t.text
            at = lines.index("  ↳ Bash  Fill the scratch file  ✓")
            assert lines[at-1] == "  ↳ Read  src/list.ts  ✓" and lines[at+1] == "  ↳ regent_threads  ✓", t.text
            # A blank row parts what is said from what is done, and two turns from each other.
            assert not lines[at-2] and lines[at-3] == "Reading first."
            said = next(i for i,line in enumerate(lines) if line.startswith("bot  → You"))
            assert not lines[said-1] and not lines[said+2], t.text
            assert lines.index("┌─────────┬──────┐")+2 == lines.index("├─────────┼──────┤")
            # Copying takes the words and not the bar in front of them.
            y = next(i for i,line in enumerate(t.lines) if "┃ Go: scripted" in line)
            t.mouse(0,y)
            t.mouse(40,y,32)
            t.mouse(40,y,release=True)
            t.send("\x07","Copied selection")
            assert b64encode(b"Go: scripted fixture") in t.raw
            # The arrow at the top goes back, as Esc does.
            t.click(2,0)
        else:
            t.send(ESC)
        t.expect("Fleet  Inbox")

# When the turn ends nothing is left running.
(home/"finish-calls").write_text("")
until(lambda: any(e["event"] == "turn" and e["status"] == "done" for e in read("history","bot","--limit","100")["rows"]))
with Tui(cols=100,rows=40,cwd=home) as t:
    t.expect("bot")
    t.send("jC","calls finished")
    assert "running" not in t.text and "Working" not in t.text, t.text
    assert "\x1b[48;2;44;49;58m".encode() not in t.raw
    t.send("/","Enter send")
    t.check(lambda t: b"48;2;44;49;58" in t.raw)
    t.send(ESC+"")
    t.check(lambda t: "Enter send   Tab" not in t.text)
    t.send("\x15")
    t.pump(.3)
    t.send(ESC,"Fleet  Inbox")
