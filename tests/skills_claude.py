"""Claude's skill helper against a scripted SDK, with the shapes of Claude Code 2.1.357."""
import json
import os
from pathlib import Path
import subprocess
from scratch import home, until

ADAPTER = Path(__file__).resolve().parents[1] / "adapters/claude-skills.mjs"
sdk = home / "sdk.mjs"
sdk.write_text("""
import { appendFileSync } from "node:fs"
const plan = JSON.parse(process.env.PLAN)
const log = (key, value) => appendFileSync(process.env.LOG, JSON.stringify({ [key]: value }) + "\\n")
export function query({ prompt, options }) {
  const { env, spawnClaudeCodeProcess, stderr, ...rest } = options
  log("options", { ...rest, regent: Object.keys(env).filter(key => key.startsWith("REGENT_")), PATH: env.PATH })
  // It ignores the first signal, like a CLI that is busy.
  const child = spawnClaudeCodeProcess({ command: "/bin/sh", args: ["-c", "trap '' TERM; echo up; while :; do sleep 0.1; done"], cwd: options.cwd, env })
  const up = new Promise(resolve => child.stdout.once("data", () => { log("pid", child.pid); resolve() }))
  const messages = (async function* () {
    for await (const { message } of prompt) {
      log("prompt", message.content)
      yield { type: "system", subtype: "status" }
      yield { type: "system", subtype: "init", skills: plan.skills }
    }
  })()
  return Object.assign(messages, {
    initializationResult: () => up.then(() => plan.hang ? new Promise(() => {}) : { commands: plan.commands }),
    close: () => log("closed", true),
  })
}
""")
bin = home / "bin"
bin.mkdir()
(bin / "claude").write_text("#!/bin/sh\nexit 9\n")
(bin / "claude").chmod(0o755)

LOCAL = dict(name="reload-skills", description="Local", builtin=True)
COMMANDS = [LOCAL, dict(name="clear", description="Not a skill", builtin=True),
            dict(name="tdd", description="Test first"), dict(name="docs", description="Write docs"),
            dict(name="long", aliases=["short"], description="By alias")]
SKILLS = ["tdd", "plugin:docs", "short", "hidden", "other:clear"]
count = 0


def start(plan, args=(), timeout=20000, wrap=(), path=bin):
    global count
    count += 1
    log = home / f"log-{count}"
    log.touch()
    env = dict(os.environ, REGENT_CLAUDE_SDK=str(sdk), PLAN=json.dumps(plan), LOG=str(log),
               REGENT_THREAD_ID="secret", REGENT_LAUNCH_PATH=f"{path}:/usr/bin:/bin")
    helper = subprocess.Popen([*wrap, "node", str(ADAPTER)], cwd=home, env=env, text=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    request = json.dumps(dict(dir=str(home), args=list(args), timeout=timeout))
    return helper, request, lambda key: [v[key] for v in map(json.loads, log.read_text().splitlines()) if key in v]


def ask(*args, **opts):
    helper, request, seen = start(*args, **opts)
    out, err = helper.communicate(request, timeout=30)
    for pid in seen("pid"):
        assert gone(pid), "Claude outlived its search"
    if helper.returncode:
        assert not out
        return err.strip(), seen
    return {s["target"]: s["description"] for s in json.loads(out)}, seen


def gone(pid):
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return not state or state.startswith("Z")


role = ["--plugin-dir", "/extra", "--add-dir=/more", "--mcp-config", "servers.json", "--agent", "helper"]
found, seen = ask(dict(skills=SKILLS, commands=COMMANDS), args=role)
assert found == {"tdd": "Test first", "plugin:docs": "Write docs", "short": "By alias", "hidden": "", "other:clear": ""}, found
assert seen("prompt") == ["/reload-skills"] and seen("closed") == [True]
options = seen("options")[0]
expected = dict(cwd=str(home), pathToClaudeCodeExecutable=str(bin / "claude"), persistSession=False, strictMcpConfig=True,
                settings=dict(disableAllHooks=True), settingSources=["user", "project", "local"], regent=[],
                PATH=f"{bin}:/usr/bin:/bin", extraArgs=dict(agent="helper"), additionalDirectories=["/more"],
                plugins=[dict(type="local", path="/extra")])
assert options == expected, options

exact, _ = ask(dict(skills=SKILLS, commands=[*COMMANDS, dict(name="plugin:docs", description="The plugin's")]))
assert exact["plugin:docs"] == "The plugin's", exact
assert ask(dict(skills=[], commands=COMMANDS))[0] == {}

# A command of that name that is not Claude's own would start a turn.
for commands in ([], [dict(name="reload-skills", description="Mine")]):
    error, seen = ask(dict(skills=SKILLS, commands=commands))
    assert "no built-in /reload-skills" in error and not seen("prompt") and seen("closed") == [True], error
assert ask(dict(commands=COMMANDS))[0] == "Claude Code sent no skill list"
assert ask(dict(commands=COMMANDS), path=home)[0] == "claude is missing from PATH"
assert ask(dict(hang=True), timeout=700)[0] == "no answer in 0.7s"

# The caller dies without a word.
helper, request, seen = start(dict(hang=True), wrap=["/bin/sh", "-c", 'exec 3<&0; "$@" <&3 & wait', "sh"])
helper.stdin.write(request)
helper.stdin.close()
pid = until(lambda: seen("pid"))[0]
helper.kill()
helper.wait()
until(lambda: gone(pid))
print("ok")
