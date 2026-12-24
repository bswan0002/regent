"""Run the summary example with the real `claude` against the scripted loopback model.

Checks what the double cannot: that this Claude Code accepts the script's flags
and returns the schema's summary, and what the request it makes holds.
"""
import json
from pathlib import Path
import shutil

import live

EXAMPLE = live.ROOT / "docs/user/examples/hooks/summarize-request.sh"
asked = []


class Model(live.Model):
    def send_tool(self, req, answer):
        if "StructuredOutput" not in [t.get("name") for t in req.get("tools", [])]:
            return None
        asked.append(req)
        done = any(b.get("type") == "tool_result" for m in req["messages"] if isinstance(m["content"], list) for b in m["content"])
        return None if done else ("StructuredOutput", dict(summary="Fix the login redirect"))


live.Model = Model
live.script = lambda messages: "done"
with live.scratch("claude") as (r, project, env):
    config = Path(env["REGENT_CONFIG_DIR"])
    (config / "hooks").mkdir(parents=True)
    shutil.copy(EXAMPLE, config / "hooks")
    (config / "config.toml").write_text('[hooks.post-request-start]\nsummarize = "hooks/summarize-request.sh"\n')
    (project / "CLAUDE.md").write_text("PROJECT_FILE_MARK")
    task = "Context first.\n\nThe login page redirects twice."
    request = json.loads(r("create", "--name", "worker", "-H", "none", "--json", task))["request"]
    item = lambda: json.loads(r("requests", request, "--json"))[0]
    hooks = lambda: json.loads(r("show", "worker"))["hooks"]
    live.until(lambda: hooks() and all(h["ended"] for h in hooks()), 60)
    assert item()["summary"] == "Fix the login redirect", (item(), hooks())
    first = asked[0]
    assert [t["name"] for t in first["tools"]] == ["StructuredOutput"], [t["name"] for t in first["tools"]]
    assert "The login page redirects twice." in json.dumps(first["messages"]) and "haiku" in first["model"]
    assert "You name tasks given to coding agents" in json.dumps(first["system"])
    assert "PROJECT_FILE_MARK" not in json.dumps(first)
    assert not list(Path(env["CLAUDE_CONFIG_DIR"]).glob("projects/**/*.jsonl")), "it saved a session"
    print("claude wrote the summary with", len(asked), "scripted model calls, no other tools and no session", flush=True)
