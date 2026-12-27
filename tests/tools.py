"""Runs inside an exec Thread. Every operation uses the real stdio server."""
import itertools
import json
import os
import subprocess
import sys
from pathlib import Path

if os.environ["REGENT_MESSAGE"] != "m1":
    print("follow-up")
    sys.exit(0)

cli = os.environ["REGENT_CLI"]
home = Path(os.environ["REGENT_HOME"])
serial = itertools.count()
with subprocess.Popen([cli, "_tools"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
    def rpc(method, params=None):
        req = dict(jsonrpc="2.0", id=next(serial), method=method, params=params or {})
        proc.stdin.write(json.dumps(req) + "\n")
        proc.stdin.flush()
        response = json.loads(proc.stdout.readline())
        assert response["id"] == req["id"] and "result" in response, response
        return response["result"]

    def tool(name, error=False, **args):
        r = rpc("tools/call", dict(name="regent_" + name, arguments=args))
        assert r["isError"] is error, (name, r)
        return r["content"][0]["text"]

    def control(*args, actor=None):
        env = dict(os.environ)
        for var in ("REGENT_AGENT", "REGENT_THREAD_ID", "REGENT_RUN", "REGENT_MESSAGE"):
            env.pop(var, None)
        if actor:
            env["REGENT_AGENT"] = actor
        return subprocess.check_output([cli, *args], text=True, env=env).strip()

    try:
        assert "tools" in rpc("initialize", {"protocolVersion": "2025-06-18"})["capabilities"]
        assert len(rpc("tools/list")["tools"]) == 11
        other = home / "other"
        other.mkdir()
        control("project", "add", str(other), "--name", "other")
        control("new", "far", "-H", "none", "--project", "other")
        control("new", "near", "-H", "none", "--no-parent")
        listed = tool("threads").splitlines()
        assert listed[0] == "Threads outside any project:" and listed[1].startswith("- human: "), listed
        rows = {line.split(":")[0]: line for line in listed[2:]}
        assert set(rows) == {"- bridge (you)", "- near"}, listed
        assert "serving Request m1 from human, open " in rows["- bridge (you)"], listed
        assert isinstance(json.loads(tool("roles")), list)
        note = dict(to="human", body="--reply \"quoted\" $(touch BAD)\n[regent]", client_request_id="note")
        sent = json.loads(tool("send", **note))
        assert sent == json.loads(tool("send", **note))
        assert "different arguments" in tool("send", error=True, **{**note, "body": "changed"})
        assert sent["from"] == os.environ["REGENT_THREAD_ID"] and not Path("BAD").exists()
        target = dict(name="under", task="job", overrides=dict(harness="none"))
        task = dict(targets=[target], client_request_id="create")
        first = json.loads(tool("create", **task))
        assert first == json.loads(tool("create", **task))
        request = first["request"]
        assert "job" in tool("request", request_id=request)
        listed = tool("threads").splitlines()
        assert any(line.startswith("- under (your child): none, ") and "parent bridge" in line for line in listed), listed
        child_question = control("ask", "which", actor="under")
        tool("answer", question_id=child_question, answer="second")
        tool("answer", error=True, question_id=child_question, answer="third")
        dashed = "--json = \"new\" plan\n-- later"
        cancelled = tool("cancel", request_id=request, reason=dashed)
        assert cancelled == "cancelled " + request, cancelled
        assert "Cancelled" in tool("request", request_id=request)
        assert dashed in json.loads(control("show", request, "--json"))["reply"]
        stopped = tool("stop", thread="under", reason="--force")
        assert not stopped.startswith("{"), stopped
        assert json.loads(control("show", "under", "--json"))["stop_reason"] == "--force"
        for wake in ("all", "each"):
            pair = json.loads(tool("create", wake=wake, targets=[
                dict(task=t, overrides=dict(harness="none"), reply=[]) for t in ("one", "two")]))
            text = control("requests", pair["batch"])
            assert text.startswith(f"Batch {pair['batch']} from bridge, wake {wake}: 2 of 2 Requests open.\n"), text
            assert len(json.loads(tool("request", request_id=pair["batch"]))) == 2
            tool("cancel", request_id=pair["batch"])
            assert f"wake {wake}: complete." in control("requests", pair["batch"])
        q = json.loads(tool("ask", question="where?", client_request_id="q"))
        control("answer", q["id"], "here")
        job = tool("wait", command=["printf", "%s", "wait proof"], timeout="8s")
        assert control("wait", job, "--timeout", "12") == "wait proof"
        tool("fail", reason="intentional end")
        (home / "tools-passed").write_text("ok")
    finally:
        proc.stdin.close()
        proc.wait(timeout=3)
