"""Bounded history pages, streaming clients, single-assignment summaries."""
import json
import select
import subprocess
import sys

from scratch import cli, home, read, run


def launch(*args):
    return subprocess.Popen([cli, *args], cwd=home, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, bufsize=1)


def line(stream, timeout=6):
    assert select.select([stream.stdout], [], [], timeout)[0], "missing update"
    got = stream.stdout.readline()
    assert got, stream.stderr.read()
    return json.loads(got)


def end(stream):
    if stream.poll() is None:
        stream.terminate()
        stream.wait(timeout=5)


def history():
    run("new", "reader", "-H", "none")
    ids = []
    for i in range(24):
        ids.append(run("send", "reader", "item-" + str(i), "--ask"))
        run("next", "reader")
        run("settle", "reader", data=f"response {i}")
    recent = read("show", "reader")
    assert len(recent["messages"]) == 16
    assert len(recent["turns"]) == 12 and recent["turns"][-1]["text"] == "response 23"
    assert recent["turns"][-1]["status"] == "done"
    latest = read("history", "reader", "--limit", "5")
    assert latest["more"] and len(latest["rows"]) == 5
    backward = latest["rows"]
    while latest["more"]:
        latest = read("history", "reader", "--before", str(backward[0]["seq"]), "--limit", "12")
        backward = latest["rows"] + backward
    assert len(backward) > 128
    run("daemon", "restart")
    forward = []
    while True:
        cursor = str(forward[-1]["seq"]) if forward else "0"
        page = read("history", "reader", "--since", cursor, "--limit", "16")
        forward.extend(page["rows"])
        if not page["more"]:
            break
    assert forward == backward and len({row["seq"] for row in forward}) == len(forward)
    assert [row["message"] for row in forward if row["event"] == "in"] == ids
    assert [json.loads(row) for row in run("peek", "reader", "--once", "--json").splitlines()] == forward[-64:]
    for bad in ("0", "-1", "129", "huge", "18446744073709551616"):
        run("history", "reader", "--limit", bad, fail=True)
    live = launch("peek", "reader", "--json", "--since", str(forward[-1]["seq"]))
    try:
        mid = run("send", "reader", "follow")
        item = line(live)
        assert item["message"] == mid and item["event"] == "in"
        assert not select.select([live.stdout], [], [], .5)[0]
        run("daemon", "restart")
        run("rename", "reader", "same")
        run("new", "reader", "-H", "none")
        run("send", "reader", "wrong thread")
        expected = run("send", "same", "still here")
        fresh = line(live)
        assert fresh["message"] == expected and fresh["text"] == "still here"
        assert fresh["seq"] > item["seq"]
        live.stdout.close()
        run("send", "same", "pipe closed")
        assert live.wait(5) == 0, (live.returncode, live.stderr.read())
    finally:
        end(live)


def summaries():
    run("new", "worker")
    key = run("send", "worker", "before summary", "--ask")
    first = read("summarize", key, "meta\n" + "🌁" * 135)
    assert first["summary"] == "meta " + "🌁" * 115
    assert run("summarize", key, "override") == first["summary"]
    assert "before summary" in run("wait", key)
    assert "meta" not in (home / "prompts-worker").read_text()
    assert read("requests", key)[0]["summary"] == first["summary"]
    run("daemon", "restart")
    assert run("summarize", key, "-",
               data="also ignored") == first["summary"]
    assert read("requests", "--all")[0]["id"] == key
    note = run("send", "worker", "ordinary message")
    run("summarize", note, "not allowed", fail=True)
    key = read("create", "--name", "second", "--summary", "Never prompt", "work")["request"]
    assert "Never prompt" not in run("wait", key)
    assert "Never prompt" not in (home / "prompts-second").read_text()
    assert run("summarize", key, "replace") == "Never prompt"


def streaming():
    result = read("create", "-H", "none", "one", "two", "three")
    batch = result["batch"]
    first, second, third = result["targets"]
    waiter = launch("wait", batch, "--json", "--timeout", "18s")
    try:
        assert len(read("requests", batch)) == 3
        run("next", second["id"])
        run("settle", second["id"], data="first to finish")
        assert line(waiter)["reply"] == "first to finish"
        assert waiter.poll() is None
        run("daemon", "restart")
        run("cancel", first["request"], "--reason", "no longer needed")
        assert line(waiter)["state"] == "Cancelled"
        proc = subprocess.run([cli, "wait", batch, "--timeout", "1s"], capture_output=True, cwd=home, timeout=5, text=True)
        assert proc.returncode == 2 and third["request"] in proc.stderr
        run("next", third["id"])
        run("settle", third["id"], "--failed", data="failed as expected")
        assert line(waiter)["state"] == "Failed"
        assert waiter.wait(4) == 0 and not waiter.stdout.read()
    finally:
        end(waiter)
    assert not read("requests")
    assert len(read("requests", "--all")) == 3


def watch():
    run("new", "a", "-H", "none")
    watcher = launch("list", "--json", "--watch")
    try:
        assert line(watcher)[0]["name"] == "a"
        assert not select.select([watcher.stdout], [], [], .6)[0]
        run("daemon", "restart")
        run("new", "z", "-H", "none")
        assert [x["name"] for x in line(watcher)] == ["a", "z"]
        watcher.stdout.close()
        run("archive", "z")
        assert watcher.wait(4) == 0
    finally:
        end(watcher)


globals()[sys.argv[1]]()
