"""Sender identity, session proof, mixed credentials and literal message bodies."""
from scratch import home, read, run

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
