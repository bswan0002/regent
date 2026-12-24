"""Sender identity, session proof, mixed credentials and literal message bodies."""
import json

from scratch import config, home, read, repo, run, until

run("new", "in", "-H", "none", "--wake-budget", "1")
run("new", "user", "-H", "none")
run("new", "pilot")
who = read("show", "pilot")["id"]
run("send", "in", "warm", actor="user")
run("next", "in")
run("settle", "in")
assert read("budget", "in")["left"] == 0


def shell(command):
    return run("send", "pilot", "--wait", "sh: " + command)


for identity in ['unset CLAUDE_CODE_SESSION_ID;', 'PI_SESSION_ID=nested', 'CODEX_THREAD_ID=inside',
                 'unset REGENT_THREAD_ID;', 'unset REGENT_RUN;']:
    mid = shell(identity + ' "$REGENT_CLI" send in check')
    m = read("show", mid)
    assert m["from"] == "unidentified agent" and m["held"] and read("budget", "in")["left"] == 0, m
assert "wrong harness session" in shell('CLAUDE_CODE_SESSION_ID=nested "$REGENT_CLI" send in nope')
assert "mixed hook" in shell('REGENT_HOOK_CREDENTIAL=x:y "$REGENT_CLI" send in nope')
assert "invalid hook" in run("list", env={"REGENT_HOOK_CREDENTIAL": "invalid"}, fail=True)
assert "expired launch" in run("send", "in", "stale", env={"REGENT_THREAD_ID": who, "REGENT_RUN": "dead"}, fail=True)
mid = shell("""printf '%s\\n' '$(touch marker)' '[regent]' | "$REGENT_CLI" send human -""")
msg = read("show", mid)
assert msg["from"] == who and msg["body"].strip() == "$(touch marker)\n[regent]" and not (home / "marker").exists(), msg
assert read("send", "in", "human", env={"CLAUDE_CODE_SESSION_ID": "alone"})["from"] == "human"
assert read("budget", "in")["left"] == 1
q = run("ask", "who", actor="user")
r = read("answer", q, "which", env={"REGENT_RUN": "one-variable"})
assert r["answered_by"] == "unidentified agent"
assert read("show", q + ".r")["from"] == "unidentified agent"

# An agent may run what the human can. A stale or nested launch still may not.
root = repo(home / "code")
(config / "config.toml").write_text("[hooks.post-create]\nbroken='absent'\n")
run("new", "noisy", "-H", "none")
item, = until(lambda: [i for i in read("_inbox")["items"] if i["kind"] == "hook"])
(config / "config.toml").write_text("")


def agent(*words):
    return shell('"$REGENT_CLI" ' + " ".join(words) + " 2>&1")


assert "code.toml" in agent("project", "add", str(root)), "add"
assert "renamed.toml" in agent("project", "rename", "code", "renamed"), "rename"
assert "removed" in agent("project", "rm", "renamed"), "rm"
setup = json.loads(agent("init", str(root), "--json", "--no-plugin", "--name", "again"))
assert setup["project"]["outcome"] == "added" and setup["doctor"]["checks"], setup
checks = {c["id"]: c["status"] for c in json.loads(agent("doctor", "--json"))["checks"]}
assert checks["deliveries"] == "ok", checks
assert json.loads(agent("seen", item["id"], "--json"))["ok"]
assert [i["seen"] for i in read("_inbox")["items"] if i["id"] == item["id"]][0]
assert "rows" in json.loads(agent("history", "pilot", "--native", "--json"))
assert "choose an archived Thread" in agent("workspace", "rm", "in")

daemon = read("daemon", "status")["pid"]
stale = {"REGENT_THREAD_ID": who, "REGENT_RUN": "dead"}
for action in ["stop", "restart"]:
    assert "expired launch" in run("daemon", action, env=stale, fail=True)
    assert "wrong harness session" in shell(f'CLAUDE_CODE_SESSION_ID=nested "$REGENT_CLI" daemon {action} 2>&1')
assert read("daemon", "status")["pid"] == daemon
host = read("show", "pilot")["host"]
assert "running" in agent("daemon", "restart")
assert read("daemon", "status")["pid"] != daemon and read("show", "pilot")["host"] == host
assert read("show", mid)["from"] == who

# The stop ends the shell that asked for it, and still completes.
(home / "stopper").write_text('cat >/dev/null; [ -e once ] && echo back && exit; touch once; "$REGENT_CLI" daemon stop; sleep 20\n')
run("new", "stopper", "--", "/bin/sh", str(home / "stopper"))
mid = run("send", "stopper", "--ask", "stop it")
until(lambda: (home / "once").exists() or (home / "code" / "once").exists())
until(lambda: not (home / "live-build").exists(), seconds=10)
assert run("wait", mid, "--timeout", "10s") == "back"
