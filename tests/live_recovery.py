"""A real harness dies or is interrupted around its durable write. Run as tests/live.py.

    python3 tests/live_recovery.py claude pi codex opencode
"""
import json
import os
from pathlib import Path
import signal
import sys
import time

import live

seen = []
lasts = []


def script(messages):
    last = json.dumps(messages[-1:])
    data = json.dumps(messages)
    keys = [k for k in ("FIRST", "CRASH", "STOPPED", "NOW", "AFTER") if "PARITY_" + k in data]
    seen.append(data)
    lasts.append(last)
    key = max(keys, key=lambda k: data.rfind("PARITY_" + k), default="auxiliary")
    if key == "NOW" and "Continue where you left off" in last:
        key = "STOPPED"
    if key in ("CRASH", "STOPPED") and not live.slow.is_set():
        live.slow.set()
        live.release.wait(30)
    return "ack " + key + (" again" if "Continue where you left off" in last else "")


live.script = script


def kill(harness, r, show, ask, entry, wait, first=False):
    live.slow.clear()
    live.release.clear()
    crash = ask("CRASH")
    assert live.slow.wait(20)
    time.sleep(wait)
    before = show()
    assert before["pid"] > 1 and before["host"] > 1
    os.kill(before["pid"], signal.SIGKILL)
    live.release.set()
    answer = r("wait", crash, "--timeout", "30")
    proof = entry(crash)
    # Whatever was said, the model has the task in its context.
    task = f"[regent {crash} from human]\\nPARITY_CRASH"
    told = [form for form in ("Continue where", "Possible repeat") if form in lasts[-1]]
    print(harness, f"killed {wait}s into {'the first' if first else 'a'} turn:", answer, told, flush=True)
    assert task in seen[-1].replace("\\\\n", "\\n"), (told, seen[-1][-900:])
    assert proof["deliveries"] <= (3 if first else 2) and answer.startswith("ack CRASH"), (answer, proof)
    # A harness can save a session only with its first answer.
    assert first or show()["session"] == before["session"]


def check(harness):
    with live.scratch(harness) as (r, project, env):
        seen.clear()
        config = Path(env["REGENT_CONFIG_DIR"])
        config.mkdir(exist_ok=True)
        (config / "config.toml").write_text("headless_idle_timeout_seconds=2\n")
        model = {"pi": ["--model", "loop/claude-sonnet-4-6"], "opencode": ["--model", "loop/fixture"]}
        r("new", "pilot", "-H", harness, "--permission-mode", "manual", *model.get(harness, []))
        r("new", "early", "-H", harness, "--permission-mode", "manual", *model.get(harness, []))
        show = lambda name="pilot": json.loads(r("show", name))
        ask = lambda text, *args, name="pilot": r("send", name, "PARITY_" + text, "--ask", *args)
        entry = lambda mid: json.loads(r("requests", mid, "--json"))[0]
        kill(harness, r, lambda: show("early"), lambda text: ask(text, name="early"), entry, 0, first=True)
        assert r("wait", ask("FIRST"), "--timeout", "25") == "ack FIRST"

        # The process dies while the model still owes its answer, first at once
        # and then with the input saved. Either way the session has it once told to continue.
        for wait in (0, 1.5):
            kill(harness, r, show, ask, entry, wait)
        before = show()

        # An interrupt before the first token must not repeat the input unmarked.
        live.slow.clear()
        live.release.clear()
        stopped = ask("STOPPED")
        assert live.slow.wait(20)
        now = ask("NOW", "--now")
        assert r("wait", now, "--timeout", "25") == "ack NOW"
        live.release.set()
        answer = r("wait", stopped, "--timeout", "25")
        print(harness, "interrupted:", answer, flush=True)
        assert answer == "ack STOPPED again", (answer, entry(stopped))

        live.until(lambda: not show()["host"])
        page = json.loads(r("history", "pilot", "--native", "--json"))
        assert not page["warning"] and page["source"], page["warning"]
        texts = [e["text"] for e in page["rows"] if e["event"] == "text"]
        assert "ack FIRST" in texts and "ack NOW" in texts, texts
        assert not any("PARITY_" in e["text"] or "[regent" in e["text"] for e in page["rows"]), page["rows"]
        assert r("wait", ask("AFTER"), "--timeout", "25") == "ack AFTER"
        assert show()["session"] == before["session"] and not show()["superseded"]
        print(harness, "native history has each answer and no delivery, then resumed", flush=True)


if __name__ == "__main__":
    failed = []
    for name in sys.argv[1:] or ["claude", "pi", "codex", "opencode"]:
        try:
            check(name)
        except Exception as error:
            failed.append(name)
            print(name, "FAILED", type(error).__name__, str(error)[:900], flush=True)
    sys.exit(bool(failed))
