"""Send a Message with selections, as Chat does. The CLI has no option for them."""
import json
from pathlib import Path
import socket


def select(home, cwd, thread, body, harness, *skills, flags=("--ask",)):
    marks, at = [], 0
    for name in skills:
        start = body.index("@" + name, at)
        at = start + len(name) + 1
        marks.append(dict(kind="skill", target=name, harness=harness,
                          start=len(body[:start].encode()), end=len(body[:at].encode())))
    home = Path(home)
    path = Path((home / "endpoint").read_text()) if (home / "endpoint").exists() else home / "api.sock"
    call = dict(protocol=1, words=["send", thread, body, *flags], actor="human", cwd=str(cwd), mentions=marks)
    with socket.socket(socket.AF_UNIX) as link:
        link.settimeout(20)
        link.connect(str(path))
        link.sendall(json.dumps(call).encode() + b"\n")
        data = b""
        while not data.endswith(b"\n"):
            part = link.recv(65536)
            assert part, "the daemon closed the call"
            data += part
    reply = json.loads(data)
    assert not reply["code"], reply["error"]
    return reply["output"].strip()
