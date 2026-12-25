"""Pick a real harness's skill in Chat with the keyboard, send it, and see the native skill reach the model.

    REGENT_CLAUDE_SDK=PATH/sdk.mjs python3 tests/live_picker.py pick claude|pi|codex|opencode
    REGENT_CLAUDE_SDK=PATH/sdk.mjs python3 tests/live_picker.py expire claude

Runs one case on the profile and scripted loopback provider of live.py.
"""
import json
import os
from pathlib import Path
import signal
import sys

what, harness = sys.argv[1:3]
sys.argv[1:] = []
import live
from terminal import Tui

PLACES = dict(claude="project/.claude/skills", pi="pi/skills", codex="project/.agents/skills", opencode="project/.opencode/skills")
MODELS = dict(pi=["--model", "loop/claude-sonnet-4-6"], opencode=["--model", "loop/fixture"])
WORD = "HELIOTROPE"
seen = []
real = live.script


def script(messages):
    data = json.dumps(messages)
    seen.append(data)
    return "ack PICKED" if "PICKED_PROMPT" in data else real(messages)


def pick():
    live.script = script
    with live.scratch(harness) as (r, project, env):
        folder = project.parent / PLACES[harness] / "regent-probe"
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(f"---\nname: regent-probe\ndescription: Probe the picker\n---\nSay {WORD}.\n")
        r("new", "pilot", "-H", harness, "--permission-mode", "manual", *MODELS.get(harness, []))
        with Tui(cwd=project, variables=env, executable=live.REGENT) as t:
            t.expect("pilot", 10)
            t.send("C", "Message")
            t.send("@regent-pro")
            t.check(lambda t: any("@regent-probe " in line and "Probe the picker" in line for line in t.lines), 40)
            for _ in range(8):  # the skill may stand below its own file's path
                chosen = next((line for line in t.lines if line.startswith("› ")), "")
                if "Probe the picker" in chosen or "@regent-probe " in chosen:
                    break
                t.send("\x1b[B")
                t.pump(.2)
            t.send("\r")
            t.check(lambda t: "Esc close" not in t.text and "@regent-probe" in t.text)
            t.send(" PICKED_PROMPT")
            t.expect("PICKED_PROMPT")
            t.send("\r")
            t.expect("ack PICKED", 40)
            t.send("\x1b", "Fleet")
        sent = [m for m in json.loads(r("show", "pilot"))["messages"] if "PICKED_PROMPT" in m["body"]]
        assert len(sent) == 1 and sent[0]["body"].startswith("@regent-probe"), sent
        mark, = sent[0]["mentions"]
        assert (mark["kind"], mark["target"], mark["harness"]) == ("skill", "regent-probe", harness), mark
        prompts = [d for d in seen if "PICKED_PROMPT" in d]
        assert prompts and WORD in prompts[0], ("the skill's text did not reach the model", prompts[:1])
        assert "Load each one" not in prompts[0], "sent as text, not as the native skill"
        print(harness, "a skill picked with the keyboard in Chat was stored as a selection and invoked natively", flush=True)


def expire():
    """The harness dies with a real approval open. Nothing runs, and the approval cannot be answered later."""
    assert harness == "claude"
    with live.scratch(harness) as (r, project, env):
        def show():
            return json.loads(r("show", "pilot"))
        r("new", "pilot", "-H", harness, "--permission-mode", "manual")
        r("wait", r("send", "pilot", "PARITY_ALPHA", "--ask"), "--timeout", "25")
        r("send", "pilot", "PARITY_GATE", "--ask")
        item, = live.until(lambda: json.loads(r("inbox", "--json"))["approvals"])
        assert item["tool"] == "Write"
        os.kill(show()["pid"], signal.SIGKILL)  # this case's own Claude, from its private store
        live.until(lambda: [i for i in json.loads(r("inbox", "--json"))["items"] if i["kind"] == "approval-expired"], 30)
        assert not json.loads(r("inbox", "--json"))["approvals"]
        r("approve", item["id"], check=False)
        assert not (project / "parity-proof.txt").exists()
        print("claude's open approval expired with its process, and a late approve ran nothing", flush=True)


dict(pick=pick, expire=expire)[what]()
