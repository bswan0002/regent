"""Put input on a real cold Codex thread through its public stdio API."""
import json
import selectors
import subprocess
from pathlib import Path


def queued(project, env, thread, insert=False):
    root = Path(env["REGENT_HOME"]).parent
    assert root.name.startswith("rgt-") and Path(env["CODEX_HOME"]).parent == root
    child = subprocess.Popen(["codex", "app-server", "--listen", "stdio://"], cwd=project, env=env,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             text=True)
    serial = 0

    def send(message):
        child.stdin.write(json.dumps(message) + "\n")
        child.stdin.flush()

    def request(method, **params):
        nonlocal serial
        serial += 1
        send(dict(id=serial, method=method, params=params))
        for _ in range(50):
            assert poll.select(6), method
            response = json.loads(child.stdout.readline())
            if response.get("id") == serial:
                assert "result" in response, (method, response.get("error"))
                return response["result"]
        raise AssertionError(method)

    with selectors.DefaultSelector() as poll:
        try:
            poll.register(child.stdout, selectors.EVENT_READ)
            request("initialize", clientInfo=dict(name="queue-test", version="0.1"), capabilities=dict(experimentalApi=True))
            send(dict(method="initialized"))
            if insert:
                request("thread/queue/add", threadId=thread, clientUserMessageId="typed-by-human",
                        input=[dict(type="text", text="PARITY_HUMAN", text_elements=[])])
                request("thread/queue/add", threadId=thread, clientUserMessageId="regent:missed",
                        input=[dict(type="text", text="PARITY_LEFTOVER", text_elements=[])])
            items = request("thread/queue/list", threadId=thread)["data"]
            return [i.get("clientUserMessageId") for i in items]
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                child.terminate()
                child.wait(timeout=5)
