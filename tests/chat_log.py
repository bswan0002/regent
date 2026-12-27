"""Scrollback, read receipts and exactly-once retry on a severed response."""
import json
from pathlib import Path
import socket
import tempfile
import threading
from scratch import home, read, run, until
from terminal import Tui

run("new","reader","-H","none")
first = run("send","human","top-visible",actor="reader")
for i in range(90):
    run("send","reader",f"distinct number {i:02} repeated words to exercise screen reflow")
with Tui(rows=14, cols=72, cwd=home) as t:
    t.expect("reader")
    t.send("C","number 89")
    assert read("show",first)["state"] == "Queued"
    t.send("\x1b[5~","Jump to latest")
    anchor = t.lines[2]
    mid = run("send","human","bottom-visible",actor="reader")
    t.send("q","q▏")
    assert anchor == t.lines[2] and read("show",mid)["state"] == "Queued"
    t.resize(36,16)
    t.check(lambda v: v.lines[2] and anchor.strip().startswith(v.lines[2].strip()[:12]))
    for _ in range(36):
        t.mouse(8,2,64)
        t.send("\x1b[5~")
        t.pump(.06)
        if "top-visible" in t.text:
            break
    t.expect("top-visible")
    until(lambda: read("show",first)["state"] == "Done")
    t.mouse(8,2,65)
    t.send("\x1b[6~")
    t.send("\x0c","bottom-visible")
    until(lambda: read("show",mid)["state"] == "Done")
    t.resize(19,4)
    t.expect("reader")
    t.send("small","small")
    t.resize(24,12)
    t.expect("number 89")
    t.send("\x1b","all projects")


def frame(conn):
    data = bytearray()
    while not data.endswith(b"\n"):
        block = conn.recv(65536)
        assert block
        data.extend(block)
    return data


# A socket in a different private home so the actual daemon, its lock and
# its path are left untouched. Forward through the normal daemon protocol.
endpoint = (home/"endpoint").read_text() if (home/"endpoint").exists() else str(home/"api.sock")
done = threading.Event()
attempts = []


def forward(proxy):
    while not done.is_set():
        try:
            client, _ = proxy.accept()
        except socket.timeout:
            continue
        with client:
            request = frame(client)
            command = json.loads(request)
            if command["words"][0] == "send":
                attempts.append(command)
                if len(attempts) in (3,4,5):
                    client.sendall(b'{"code":2,"error":"explicit rejection"}\n')
                    continue
            with socket.socket(socket.AF_UNIX) as server:
                server.connect(endpoint)
                server.sendall(request)
                reply = frame(server)
            if command["words"][0] == "send" and len(attempts) == 1:
                assert not json.loads(reply)["code"]
                continue  # committed to the daemon but lost on the way back
            client.sendall(reply)


with tempfile.TemporaryDirectory(dir="/tmp",prefix="rgt-retry-") as second, socket.socket(socket.AF_UNIX) as proxy:
    proxy.bind(str(Path(second)/"api.sock"))
    proxy.listen()
    proxy.settimeout(.1)
    worker = threading.Thread(target=forward,args=(proxy,),daemon=True)
    worker.start()
    try:
        with Tui(cwd=home,REGENT_HOME=second) as t:
            t.expect("reader")
            t.send("C","Message")
            t.send("send-just-once\r","Delivery unknown")
            t.send("\x1b[A","Use Ctrl+R")
            t.send("\x1b","Fleet")
            t.send("C","Delivery unknown")
            t.send("\x12","Sent")
            assert len(attempts) == 2 and attempts[0]["id"] and attempts[0] == attempts[1]
            t.send("batch-first\r","explicit rejection")
            t.send("batch-second\r","Unsent (2)")
            t.send("amended\r","Unsent (3)")
            t.send("\x1b[A","amended▏")
            t.send(" now","amended now")
            t.send("\x12","Sent")
            t.send("\r")
            until(lambda:len(attempts)==8)
            t.send("\x1b","Fleet")
    finally:
        done.set()
        worker.join(timeout=2)
texts = [m["text"] for m in read("history","reader")["rows"] if m["event"]=="in"]
assert texts.count("send-just-once") == 1 and texts[-3:] == ["batch-first","batch-second","amended now"], texts[-5:]
