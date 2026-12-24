"""Spoken by the fake attached Claude, using only that launch's lease."""
from pathlib import Path
import json
import os
import subprocess
import sys
import uuid

root = Path(os.environ["REGENT_HOME"])
assert root.parent.name.startswith("regent-e2e.")
session = sys.argv[1]
nested, cleared = str(uuid.uuid4()), str(uuid.uuid4())
launch = Path(os.environ["CLAUDE_PLUGIN_ROOT"]) / "hooks/launch.sh"


def hook(event, sid=session, env=None, **fields):
    return subprocess.check_output(["sh", launch, event], text=True, timeout=8, env=env,
                                   input=json.dumps(dict(session_id=sid, **fields)))


def show():
    return json.loads(subprocess.check_output([os.environ["REGENT_CLI"], "show", "plugin-hooks"]))


hook("SessionStart", source="startup")
hook("UserPromptSubmit", nested, prompt="nested")
hook("SessionStart", nested, source="clear")
assert show()["session"] == session and not show()["busy"]
hook("UserPromptSubmit", prompt_id="first", prompt="mine")
hook("PermissionRequest", tool_name="Write")
assert "Write" in show()["activity"]
hook("Stop", nested, last_assistant_message="nested")
hook("Stop", prompt_id="another", last_assistant_message="wrong turn")
assert show()["busy"]
# A claude that an attached pi's shell started inherits all but the Claude mark.
other = {k: v for k, v in os.environ.items() if k != "REGENT_CLAUDE_WAKE"}
hook("Stop", env=other, prompt_id="first", last_assistant_message="another harness")
assert show()["busy"]
hook("Interrupt", prompt_id="first")
assert not show()["busy"]
hook("SessionEnd", reason="clear")
hook("SessionStart", "../unrelated", source="clear")
assert show()["session"] == session
hook("SessionStart", cleared, source="clear")
assert show()["session"] == cleared
hook("SessionStart", nested, source="clear")
assert show()["session"] == cleared
(root / "plugin_hooks-passed").touch()
