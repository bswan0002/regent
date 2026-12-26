"""Exercise the installed plugin entrypoints without installing anything."""
import json
import os
from pathlib import Path
import subprocess
import sys
from scratch import gone, home, read, run, until

root = Path(__file__).resolve().parents[1]


def entrypoints():
    plugin = root / "plugins/regent"
    market = json.loads((root / ".claude-plugin/marketplace.json").read_text())
    item, = market["plugins"]
    assert market["name"] == item["name"] == "regent" and root / item["source"] == plugin
    manifest = json.loads((plugin / ".claude-plugin/plugin.json").read_text())
    assert manifest["name"] == "regent"
    config = json.loads((plugin / ".mcp.json").read_text())["mcpServers"]["regent"]
    env = dict(PATH=os.environ["PATH"], HOME=str(home), CLAUDE_PLUGIN_ROOT=str(plugin),
               REGENT_HOME=str(home / "unused"))
    hooks = json.loads((plugin / "hooks/hooks.json").read_text())
    assert (plugin / "hooks" / hooks["modules"][0]).is_file()
    events = hooks["hooks"] | json.loads((plugin / manifest["hooks"]).read_text())["hooks"]
    assert {"SessionStart", "UserPromptSubmit", "Stop", "Interrupt", "SubagentStop"} <= events.keys()
    for event, groups in events.items():
        cmd = groups[0]["hooks"][0]["command"]
        assert event in cmd
        assert subprocess.check_output(["sh", "-c", cmd], cwd=home, input=b"{}", env=env, timeout=3) == b""
    messages = [dict(jsonrpc="2.0", id=i, method=method) for i, method in enumerate(
                ("initialize", "tools/list", "ping", "tools/call"))]
    cmd = [config["command"], *(v.replace("${CLAUDE_PLUGIN_ROOT}", str(plugin)) for v in config["args"])]
    out = subprocess.check_output(cmd, text=True, input="\n".join(map(json.dumps, messages))+"\n",
                                  cwd=home, env=env, timeout=3)
    init, tools, ping, off = map(json.loads, out.splitlines())
    assert init["result"]["capabilities"] == {"tools": {}}
    assert tools["result"]["tools"] == [] and ping["result"] == {} and off["error"]["code"] == -32601
    assert not (home / "unused").exists()

    # A pipe that something else holds open must not keep it alive without Claude.
    script = 'sh "$0" channel <&3 >/dev/null & echo $!; sleep .3'
    hold, keep = os.pipe()
    pid = int(subprocess.check_output(["sh", "-c", f"exec 3<&{hold}; {script}", plugin / "hooks/launch.sh"],
                                      env=env, pass_fds=[hold], timeout=5))
    until(lambda: gone(pid))
    os.close(hold)
    os.close(keep)


def attached(probe):
    """The fake attached Claude speaks this probe's part."""
    # Regent finds claude by the login shell's PATH. Never let that be the real one.
    found = subprocess.check_output([os.environ["SHELL"], "-ilc", "command -v claude"], text=True, cwd=home).split()[-1]
    assert Path(found).resolve() == root / "tests/bin/claude", found
    assert home.parent in Path(os.environ["HOME"]).resolve().parents, "HOME is not scratch"
    if os.environ.get("TEST_SLOW") == "1":
        (home / "slow").touch()
    (home / "plugin-probe").write_text(probe + ".py")
    run("new", probe.replace("_", "-"))
    run("attach", probe.replace("_", "-"), "--here", "--idle-wake", "hook" if probe == "plugin_hooks" else "channel", timeout=120)
    assert (home / (probe + "-passed")).exists()
    if probe == "plugin_lost":
        for message in (home / "lost-id").read_text().split():
            until(lambda: read("show", message)["state"] == "Done", 20)
        prompts = [p for f in home.glob("prompts-*") for p in f.read_text().split("----") if "only once" in p]
        assert len(prompts) == 1, prompts


if sys.argv[1:]:
    attached(sys.argv[1])
else:
    entrypoints()
