"""A Codex app-server that says only what the test tells it to.

The test appends JSON lines to `$CODEX_HOME/say`: {"send": MESSAGE} goes to the
client as it is, and {"answer": METHOD, ...} changes how that request is answered,
where {"hold": true} leaves it unanswered and "then" is the answer to later ones. {"pause": SECONDS} says nothing for
a while. Every message from the client is a line
in `$CODEX_HOME/heard`. `$CODEX_HOME/told` is how much of `say` it has carried out.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import select
import socket
import struct
import sys
import time

folder = Path(os.environ["CODEX_HOME"])
answers = {
    "thread/start": {"thread": {"id": "t1"}, "model": "codex-default"},
    "thread/resume": {"thread": {"id": "t1"}, "model": "changed-default"},
    "skills/list": {"data": []}, "turn/start": {"turn": {"id": "u1"}},
    "thread/queue/add": {"queuedSubmission": {"id": "q1"}}, "thread/queue/delete": {"deleted": True},
    "thread/queue/list": {"data": []}, "thread/backgroundTerminals/list": {"data": []},
    "thread/read": {"thread": {"turns": []}},
}


def frame(text):
    data = text.encode()
    size = bytes([len(data)]) if len(data) < 126 else b"\x7e" + struct.pack(">H", len(data))
    return b"\x81" + size + data


def frames(buffer):
    while len(buffer) >= 2:
        size, at = buffer[1] & 127, 2
        if size == 126:
            size, at = struct.unpack(">H", buffer[2:4])[0], 4
        elif size == 127:
            size, at = struct.unpack(">Q", buffer[2:10])[0], 10
        if len(buffer) < at + 4 + size:
            return
        mask, body = buffer[at:at + 4], buffer[at + 4:at + 4 + size]
        del buffer[:at + 4 + size]
        yield bytes(b ^ mask[i % 4] for i, b in enumerate(body)).decode()


def serve(path):
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(path)
    listener.listen(1)
    client, _ = listener.accept()
    hello = b""
    while b"\r\n\r\n" not in hello:
        hello += client.recv(4096)
    key = next(line.split(b": ")[1] for line in hello.split(b"\r\n") if line.lower().startswith(b"sec-websocket-key"))
    accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
    client.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
    folder.mkdir(exist_ok=True)
    script = folder / "say"
    script.touch()
    said, buffer = script.stat().st_size, bytearray()
    while True:
        if select.select([client], [], [], .02)[0]:
            data = client.recv(65536)
            if not data:
                return
            buffer += data
        for raw in frames(buffer):
            message = json.loads(raw)
            with open(folder / "heard", "a") as log:
                log.write(raw + "\n")
            if "method" in message and "id" in message:
                answer = answers.get(message["method"], {})
                if "then" in answer:
                    answers[message["method"]] = answer.pop("then")
                if not answer.get("hold"):
                    body = answer if "error" in answer else {"result": answer}
                    client.sendall(frame(json.dumps({"id": message["id"], **body})))
        with open(script) as lines:
            lines.seek(said)
            while (line := lines.readline()).endswith("\n"):
                said = lines.tell()
                order = json.loads(line)
                if "pause" in order:
                    time.sleep(order["pause"])
                elif "send" in order:
                    client.sendall(frame(json.dumps(order["send"])))
                else:
                    answers[order.pop("answer")] = order
                (folder / "told").write_text(str(said))


if sys.argv[1] == "app-server":
    serve(sys.argv[sys.argv.index("--listen") + 1].removeprefix("unix://"))
else:
    # The TUI: it stays until the test closes it.
    (folder / "tui").touch()
    while (folder / "tui").exists():
        time.sleep(.05)
