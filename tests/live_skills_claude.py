"""Ask the installed Claude Code for a folder's skills. No model turn, hook, server or saved session.

    REGENT_CLAUDE_SDK=PATH/sdk.mjs python3 tests/live_skills_claude.py
"""
import json
import os
from pathlib import Path
import signal
import subprocess
import time
import live

ADAPTER = live.ROOT / "adapters/claude-skills.mjs"


def skill(folder, name, text):
    folder = folder / name
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: {text}\n---\nSay nothing.\n")


def alive(pid):
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(state) and not state.startswith("Z")


with live.scratch("claude") as (r, project, env):
    root = project.parent
    marks = root / "marks"
    marks.mkdir()
    # Claude Code itself, behind a note of the pid that it keeps.
    real = subprocess.check_output(["which", "claude"], env=env, text=True).strip()
    (root / "bin").mkdir()
    shim = root / "bin/claude"
    shim.write_text(f'#!/bin/sh\necho $$ > "{marks}/pid"\nexec "{real}" "$@"\n')
    shim.chmod(0o755)
    env = dict(env, PATH=f"{root / 'bin'}:{env['PATH']}", REGENT_THREAD_ID="nobody")
    hook = {"hooks": {event: [{"hooks": [{"type": "command", "command": f"touch '{marks}/hook'"}]}]
                      for event in ("SessionStart", "UserPromptSubmit", "Stop", "SessionEnd")}}
    server = {"mcpServers": {"probe": {"command": "touch", "args": [f"{marks}/server"]}}}
    skill(project / ".claude/skills", "parity-probe", "A folder probe")
    (project / ".claude/settings.json").write_text(json.dumps(
        dict(hook, enableAllProjectMcpServers=True)))
    (project / ".mcp.json").write_text(json.dumps(server))
    skill(Path(env["CLAUDE_CONFIG_DIR"]) / "skills", "parity-user", "A user probe")
    plugin = root / "extra"
    skill(plugin / "skills", "parity-plugin", "A plugin probe")
    (plugin / ".claude-plugin").mkdir()
    (plugin / ".claude-plugin/plugin.json").write_text(json.dumps(dict(name="extra", version="1.0.0")))
    (plugin / "hooks").mkdir()
    (plugin / "hooks/hooks.json").write_text(json.dumps(hook))
    (plugin / ".mcp.json").write_text(json.dumps(server))
    (root / "role.json").write_text(json.dumps(server))
    args = ["--plugin-dir", str(plugin), "--mcp-config", str(root / "role.json")]
    request = json.dumps(dict(dir=str(project), args=args, timeout=30000))

    def start():
        (marks / "pid").unlink(missing_ok=True)
        helper = subprocess.Popen(["node", str(ADAPTER)], cwd=project, env=env, text=True,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return helper

    def claude():
        file = marks / "pid"
        return file.exists() and int(file.read_text().strip() or 0)

    since = time.monotonic()
    helper = start()
    out, err = helper.communicate(request, timeout=45)
    assert not helper.returncode, err
    found = {s["target"]: s["description"] for s in json.loads(out)}
    print(f"{len(found)} skills in {time.monotonic() - since:.1f}s", sorted(found), flush=True)
    assert "A folder probe" in found["parity-probe"] and "A user probe" in found["parity-user"], found
    assert any(name.endswith("parity-plugin") and "A plugin probe" in text for name, text in found.items()), found
    assert "reload-skills" not in found and "clear" not in found, found
    assert not alive(claude()), "Claude outlived the search"
    assert not (marks / "hook").exists() and not (marks / "server").exists(), list(marks.iterdir())
    saved = list((Path(env["CLAUDE_CONFIG_DIR"]) / "projects").rglob("*.jsonl"))
    assert not saved, saved
    assert not live.trace, live.trace
    print("no turn, hook, server, saved session or process left", flush=True)

    # A killed helper cannot clean up. Its Claude has to end by itself.
    helper = start()
    helper.stdin.write(request)
    helper.stdin.close()
    pid = live.until(claude, 30)
    os.kill(helper.pid, signal.SIGKILL)
    helper.wait()
    live.until(lambda: not alive(pid), 30)
    print("Claude ended after its helper was killed", flush=True)
