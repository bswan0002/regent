"""Fan-out and ensemble review on real Claude Code, Codex and pi, with the shipped roles
and skill. The model is live.py's scripted loopback provider, so nothing is paid for."""
import json
from pathlib import Path
import re
import shutil
import sys

# live.py configures one harness at a time, except for a swap, which needs all four.
sys.argv.append("--swap")
import live
from live import ROOT, scratch, until

EXAMPLES = ROOT / "docs/user/examples"
MODELS = {"claude": "claude-sonnet-4-6", "codex": "gpt-5.4", "pi": "loop/claude-sonnet-4-6"}
TASK = "Review pull request https://github.com/acme/demo/pull/8. Its branch is fix; compare it with main."
asked = []


class Model(live.Model):
    """The implementor calls regent_create. Each child answers with what it was asked."""

    def send_tool(self, req, answer):
        if answer != "ack DELEGATE" or getattr(self.server, "handed", False):
            return None
        for tool in req.get("tools", []):
            if tool.get("name", "").endswith("regent_create"):
                self.server.handed = True
                return tool["name"], self.server.handout
        return None


def script(messages):
    text = json.dumps(messages)
    asked.append(text)
    if "PARITY_IMPLEMENT" in text:
        return "report: " + " ".join(sorted(set(re.findall(r"finding-\w+", text)))) if "[regent reply to" in text else "ack DELEGATE"
    found = re.findall(r"Check the (\w+) page", text)
    if found:
        return "finding-" + found[-1]
    return "finding-review" if TASK in text else "ack auxiliary"


live.Model = Model
live.script = script


def install(env, role, model=None):
    folder = Path(env["REGENT_CONFIG_DIR"]) / "roles"
    folder.mkdir(parents=True, exist_ok=True)
    text = (EXAMPLES / f"roles/{role}.toml").read_text()
    (folder / f"{role}.toml").write_text(re.sub(r"<your [^>]+>", model or "", text))


def implement(r, handout):
    r.provider.handout = handout
    r.provider.handed = False
    asked.clear()
    r("new", "maker", "-H", "claude", "--model", MODELS["claude"], "--permission-mode", "bypassPermissions")
    top = r("send", "maker", "PARITY_IMPLEMENT", "--ask")
    until(lambda: json.loads(r("show", top))["state"] == "Waiting", 60)
    children = [t for t in json.loads(r("list", "--all", "--json")) if t["name"] != "maker"]
    for t in children:
        a = json.loads(r("show", t["id"]))
        assert a["parent"] and not a["attached"], a["name"]
    reply = r("wait", top, "--timeout", "30")
    turns = [t["text"] for t in json.loads(r("show", "maker"))["turns"] if t["status"] != "started"]
    assert len(turns) == 2, ("one wake with every Reply", turns)
    return reply, children


def fanout():
    with scratch("claude") as (r, project, env):
        install(env, "ui-check", MODELS["codex"])
        reply, children = implement(r, dict(role="ui-check", targets=[
            dict(task="Check the login page"), dict(task="Check the settings page")]))
        assert reply == "report: finding-login finding-settings", reply
        assert [t["harness"] for t in children] == ["codex", "codex"]
        print("two Codex checks from one Claude create, one wake", flush=True)


def ensemble():
    with scratch("claude") as (r, project, env):
        install(env, "ensemble-reviewer")
        skill = EXAMPLES / "skills/ensemble-review"
        shutil.copytree(skill, Path(env["CLAUDE_CONFIG_DIR"]) / "skills/ensemble-review")
        targets = [json.loads(t) for t in re.findall(r"`(\{.*\})`", (skill / "SKILL.md").read_text())]
        for t in targets:
            t["overrides"]["model"] = MODELS[t["overrides"]["harness"]]
        reply, children = implement(r, dict(role="ensemble-reviewer", task=TASK, wake="all", targets=targets))
        assert reply == "report: finding-review", reply
        assert sorted(t["harness"] for t in children) == ["claude", "codex", "pi"]
        for t in children:
            a = json.loads(r("show", t["id"]))
            assert a["effort"] == "high" and a["dir"] == str(project) and a["turns"][-1]["status"] == "done", a["name"]
        assert any("ensemble-review" in text for text in asked), "Claude lists the skill"
        print("one review each on Claude Code, Codex and pi, one wake", flush=True)


for name in [a for a in sys.argv[1:] if not a.startswith("--")] or ["fanout", "ensemble"]:
    {"fanout": fanout, "ensemble": ensemble}[name]()
