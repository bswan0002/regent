"""Exercise each tool from the actual harness. Authorize only the scripted calls."""
import json


def exercise(r, ask, show, until, harness):
    pilot = show()["id"]
    names = set()

    def read(*args):
        return json.loads(r(*args, "--json"))

    def invoke(name, expected, /, **args):
        assert name not in names
        plan = dict(name=name, args=args, seen=[])
        r.provider.plan = plan
        outer = ask("CATALOG")

        def done():
            a = show()
            for item in a["approvals"]:
                assert item["tool"].endswith("regent_" + name), (name, item["tool"])
                r("approve", item["id"])
            status = read("show", outer)["state"]
            if name == "ask" and status == "Waiting":
                for m in read("_inbox")["messages"]:
                    if m["question"] and m["from"] == pilot:
                        assert m["body"] == args["question"]
                        r("answer", m["id"], "yes")
            return status in ("Done", "Failed") and not a["turn"]

        until(done, seconds=35)
        assert plan["seen"] and expected in plan["seen"][0], (name, str(plan["seen"])[:280])
        answer = r("wait", outer, "--timeout", "4")
        told = answer.endswith(" failed: catalog failure") if name == "fail" else answer == "ack CATALOG"
        assert told, (name, answer[:160])
        names.add(name)
        print(harness, "tool", name, flush=True)

    invoke("threads", "- pilot (you): ")
    invoke("roles", "general")
    invoke("send", "catalog note", to="human", body="catalog note")
    assert any(m["from"] == pilot and m["body"] == "catalog note" for m in read("_inbox")["messages"])
    invoke("create", "manual", task="catalog job", overrides={"harness": "none"}, reply=[], name="manual")
    task = read("show", "manual")
    assert task["parent"] == pilot
    child = next(m["id"] for m in task["messages"] if m["body"] == "catalog job")
    invoke("request", "catalog job", request_id=child)
    invoke("cancel", child, request_id=child, reason="new plan")
    assert read("show", child)["state"] == "Cancelled"
    r("new", "source", "-H", "none")
    q = r("ask", "Choose", actor="source")
    invoke("answer", q, question_id=q, answer="two")
    assert read("show", q + ".r")["from"] == pilot and read("show", q)["reply"] == "two"
    invoke("stop", "source", thread="source", reason="done")
    assert read("show", "source")["stopped"]
    invoke("ask", "catalog question", question="catalog question")
    assert any(m["body"] == "yes" and m["kind"] == "Reply" for m in show()["messages"])
    invoke("wait", "m", command=["printf", "catalog-wait"], timeout="15s")
    assert any(m["body"] == "catalog-wait" and m["kind"] == "Reply" for m in show()["messages"])
    invoke("fail", "failed", reason="catalog failure")
    assert len(names) == 11
