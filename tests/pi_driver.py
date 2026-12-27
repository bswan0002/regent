"""The pi driver against a scripted RPC peer: skills, refusals, an early abort and runs of its own."""
import json
import os
from pathlib import Path
import signal
import socket
import sys
import threading
import time

BODY = "Read the diff.\n\n</skill>\n\nthe diff"


def peer():
    """What pi 1.11 does with a prompt, one word of the body at a time."""
    home = Path(os.environ["REGENT_HOME"])
    session = Path(sys.argv[sys.argv.index("--session") + 1])
    session.touch()
    files = [session]
    lock = threading.RLock()
    # Whatever Regent asked for, so that a test can tell a report from a choice.
    ran = home / "pi-model"
    model = dict(zip(("provider", "id"), ran.read_text().split("/"))) if ran.exists() else None
    with (home / "launches").open("a") as log:
        print(json.dumps(sys.argv), file=log)
    state = dict(running=False, abort=False)
    steers = []

    def emit(**payload):
        with lock:
            print(json.dumps(payload), flush=True)

    def answer(call, **data):
        emit(type="response", command=call["type"], id=call.get("id"), success=True, data=data)

    def expand(text):
        name, _, args = text.partition(" ")
        if name != "/skill:review":
            return text
        return f'<skill name="review" location="/s/review">\n{BODY}\n</skill>\n\n{args.strip()}'

    def message(role, text, **more):
        return dict(role=role, content=[dict(type="text", text=text)], timestamp=int(time.time() * 1000), **more)

    def run(text):
        emit(type="agent_start")
        if "SWITCH" in text:
            files.append(session.with_name("moved.jsonl"))
        user = message("user", text)
        with files[-1].open("a") as rows:
            print(json.dumps(dict(type="message", id=str(user["timestamp"]), message=user)), file=rows)
        if "CRASH" in text and not (home / "crashed").exists():
            (home / "crashed").touch()
            os._exit(1)
        emit(type="message_start", message=user)
        while "HOLD" in text and not steers and not state["abort"]:
            time.sleep(.02)
        for steer in steers[:]:
            steers.remove(steer)
            emit(type="message_start", message=steer)
            text = steer["content"][0]["text"]
        if state["abort"]:
            emit(type="message_end", message=message("assistant", "", stopReason="aborted"))
        else:
            said = message("assistant", "pi heard " + text, stopReason="toolUse")
            said["content"].append(dict(type="toolCall", id="t1", name="bash", arguments=dict(command="SECRET_ARGUMENT")))
            emit(type="message_end", message=said)
            for call, wrong in [("good", False), ("bad", True)] if "TOOLS" in text else []:
                emit(type="tool_execution_start", toolCallId=call, toolName="bash", args=dict(command="ls"))
                emit(type="tool_execution_end", toolCallId=call, toolName="bash", isError=wrong)
            emit(type="message_end", message=dict(role="assistant", content=[], stopReason="stop"))
        state.update(running=False)
        emit(type="agent_settled", aborted=state["abort"])

    def own_run():
        """An extension's run. An input that arrives meanwhile is read before the run ends."""
        while True:
            while not (home / "own").exists():
                time.sleep(.02)
            state.update(running=True, abort=False)
            emit(type="agent_start")
            emit(type="message_start", message=message("user", "extension's own"))
            emit(type="message_end", message=message("assistant", "OWN TEXT", stopReason="stop"))
            (home / "own").unlink()
            while not steers and not (home / "own-end").exists():
                time.sleep(.02)
            for steer in steers[:]:
                steers.remove(steer)
                emit(type="message_start", message=steer)
                text = steer["content"][0]["text"]
                said = [] if "SILENT" in text else [dict(type="text", text="pi heard " + text)]
                emit(type="message_end", message=dict(role="assistant", content=said, stopReason="stop"))
            state.update(running=False)
            emit(type="agent_settled")

    threading.Thread(target=own_run, daemon=True).start()

    def prompt(call):
        text = call["message"]
        if "LATE" in text and not (home / "late-once").exists():
            (home / "late-once").touch()
            time.sleep(.7)
        if "REFUSE" in text:
            emit(type="response", command="prompt", id=call["id"], success=False, error="No API key for fixture")
        elif "HANDLE" in text:
            answer(call, disposition="handled")
        elif state["running"]:
            steers.append(message("user", expand(text)))
            answer(call, disposition="queued")
        else:
            state.update(running=True, abort=False)
            answer(call, disposition="started")
            run(expand(text))

    for line in sys.stdin:
        call = json.loads(line)
        with (home / "calls").open("a") as log:
            print(line.strip(), file=log)
        op = call["type"]
        if op == "prompt":
            threading.Thread(target=prompt, args=[call], daemon=True).start()
        elif op == "get_state":
            answer(call, model=model, sessionFile=str(files[-1]), isStreaming=state["running"], pendingMessageCount=len(steers))
        elif op == "get_commands":
            if (home / "no-list").exists():
                emit(type="response", command=op, success=False, error="unknown command")
            else:
                answer(call, commands=[dict(name="skill:review", source="skill", sourceInfo=dict(path="/s/review")),
                                       dict(name="review", source="prompt")])
        elif op == "clear_queue":
            answer(call, steering=[steers.pop()["content"][0]["text"] for _ in steers[:]], followUp=[])
        elif op == "abort":
            state["abort"] = state["running"]
            while state["running"]:
                time.sleep(.01)
            answer(call)


if "--mode" in sys.argv:
    peer()
    sys.exit()

from scratch import config, home, read, run, until

bin_dir = home / "bin"
bin_dir.mkdir()
(bin_dir / "pi").write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).resolve()}" "$@"\n')
(bin_dir / "pi").chmod(0o700)
(config / "roles").mkdir(exist_ok=True)
(config / "roles/scripted.toml").write_text(f"harness = 'pi'\n[launch.env]\nPATH = '{bin_dir}'\n")
run("new", "pilot", "--role", "scripted")


def calls(kind="prompt"):
    return [c for c in map(json.loads, (home / "calls").read_text().splitlines()) if c["type"] == kind]


def select(body, *skills, words=("--ask",), path="/s/review"):
    """Send as Chat does, with each @skill of the body selected."""
    marks = []
    for name in skills:
        at = body.index("@" + name)
        marks.append(dict(kind="skill", harness="pi", target=name, path=path, start=at, end=at + len(name) + 1))
    with socket.socket(socket.AF_UNIX) as stream:
        pointer = home / "endpoint"
        stream.connect(pointer.read_text() if pointer.exists() else str(home / "api.sock"))
        frame = dict(words=["send", "pilot", body, *words], cwd=str(home), pid=os.getpid(), mentions=marks)
        stream.sendall(json.dumps(frame).encode() + b"\n")
        reply = json.loads(stream.makefile("rb").readline())
    assert not reply["code"], reply
    return reply["output"].strip()


def done(mid):
    return run("wait", mid, "--timeout", "10")


# A leading skill is pi's own command. Its echo holds the skill's file and still names the delivery.
first = select("@review the diff", "review")
assert BODY in done(first)
sent = calls()[-1]["message"]
assert sent.startswith("/skill:review [regent ") and sent.endswith("\nthe diff"), sent
assert read("show", first)["verdict"] == "read"
rows = json.loads(run("history", "pilot", "--json"))["rows"]
texts = [row["text"] for row in rows if row["event"] == "text"]
assert len(texts) == 1 and texts[0].startswith("pi heard") and "SECRET_ARGUMENT" not in texts[0], texts
# Anything else is text with the skill's file, as is a skill pi no longer lists there.
for body, names, path in (("Use @review here", ["review"], "/s/review"), ("@review it", ["review"], "/moved")):
    done(select(body, *names, path=path))
    assert calls()[-1]["message"].startswith("[regent ") and path in calls()[-1]["message"]
(home / "no-list").touch()
done(select("@review unlisted", "review"))
assert calls()[-1]["message"].startswith("[regent ")
(home / "no-list").unlink()

# A tool that failed is on record as such.
done(run("send", "pilot", "TOOLS", "--ask"))
ends = [(row["source"], row["text"]) for row in json.loads(run("history", "pilot", "--json"))["rows"] if row["event"] == "tool-end"]
assert ends == [("good", "tool complete"), ("bad", "tool failed")], ends

# A steered skill is read into the running turn, and the empty closing message keeps the answer.
hold = run("send", "pilot", "HOLD", "--ask")
until(lambda: read("show", "pilot")["begun"])
steer = select("@review steered", "review", words=("--mode", "steer"))
assert "steered" in done(hold)
assert calls()[-1]["message"].startswith("/skill:review ") and read("show", steer)["verdict"] == "read"

# pi's refusal fails the Request with pi's reason, on the same process.
process = read("show", "pilot")["pid"]
refused = run("send", "pilot", "REFUSE", "--ask")
until(lambda: read("show", refused)["state"] == "Failed")
assert "No API key" in read("show", refused)["reply"] and read("show", refused)["attempts"] == 0
# A refused steer goes out again by itself and leaves the turn alone.
hold = run("send", "pilot", "HOLD again", "--ask")
until(lambda: read("show", "pilot")["begun"])
run("send", "pilot", "REFUSE this steer", "--mode", "steer")
until(lambda: any("REFUSE this" in c["message"] for c in calls()))
run("send", "pilot", "go on", "--mode", "steer")
assert "go on" in done(hold)
# An extension that handles an input ends its turn, not the process.
handled = run("send", "pilot", "HANDLE", "--ask")
until(lambda: read("show", handled)["state"] == "Waiting")
assert read("show", handled)["verdict"] == "read"
run("cancel", handled)

# An abort that lands before pi starts the run stops that run too. pi has read the input by then, so it is
# continued and not sent again.
late = run("send", "pilot", "LATE HOLD", "--ask")
until(lambda: any("LATE" in c["message"] for c in calls()))
urgent = run("send", "pilot", "urgent", "--ask", "--now")
assert "urgent" in done(urgent)
assert len(calls("abort")) >= 2
assert "Continue where you left off" in done(late)
assert sum("LATE" in c["message"] for c in calls()) == 1
assert read("show", "pilot")["pid"] == process

# pi takes a Request while an extension's run is under way. That run's own text never answers it. The host is
# held still until the run is under way and the prompt waits, so that it always hands pi the prompt then.


def during_own_run(body):
    host = read("show", "pilot")["host"]
    os.kill(host, signal.SIGSTOP)
    try:
        (home / "own").touch()
        until(lambda: not (home / "own").exists())
        mid = run("send", "pilot", body, "--ask")
        until(lambda: any(p["op"] == "prompt" for p in read("show", "pilot")["pending"]))
    finally:
        os.kill(host, signal.SIGCONT)
    until(lambda: any(body in c["message"] for c in calls()))
    return mid


talk = during_own_run("TALK")
assert "TALK" in done(talk) and "OWN TEXT" not in done(talk), done(talk)
for body in ("SILENT", "HANDLE this too"):
    mute = during_own_run(body)
    until(lambda: read("show", mute)["verdict"] == "read")
    (home / "own-end").touch()
    until(lambda: read("show", mute)["state"] != "Running")
    assert read("show", mute)["state"] == "Waiting", (body, read("show", mute)["reply"])
    if body == "SILENT":
        run("cancel", mute)
        (home / "own-end").unlink()
# An extension that handles a prompt often answers it in a run it starts later. The Waiting Request takes
# that run's text, whatever it is about: pi does not say why the run started.
(home / "own").touch()
assert done(mute) == "OWN TEXT"
until(lambda: not read("show", "pilot")["busy"])
(home / "own-end").unlink()

# A Thread that names no model keeps the first one pi reports, also when pi's default changes. A named one
# stays, whatever pi reports.


def launched(name):
    """The --model of each launch of this Thread's pi."""
    session = read("show", name)["session"]
    rows = [json.loads(line) for line in (home / "launches").read_text().splitlines()]
    return [row[row.index("--model") + 1] if "--model" in row else None for row in rows if session in row]


assert read("show", "pilot")["model"] == ""
for name, words in (("plain", ()), ("chosen", ("--model", "mine/picked"))):
    run("new", name, "--role", "scripted", *words)
    for default in ("loop/first", "loop/second"):
        (home / "pi-model").write_text(default)
        run("send", name, "hello", "--wait")
        run("stop", name)
        until(lambda: not read("show", name)["host"])
assert read("show", "plain")["model"] == "loop/first" and launched("plain") == [None, "loop/first"], launched("plain")
assert read("show", "chosen")["model"] == "mine/picked" and launched("chosen") == ["mine/picked"] * 2, launched("chosen")
(home / "pi-model").unlink()

# An extension moves pi to another file. pi then saves an input there and dies before it says so. The receipt
# is in the new file, so the input is continued, and the next process opens that file.
old = Path(read("show", "pilot")["session"])
run("send", "pilot", "SWITCH", "--wait")
moved = read("show", "pilot")
assert moved["session"] == moved["transcript"] == str(old.with_name("moved.jsonl")), moved["transcript"]
crash = run("send", "pilot", "CRASH", "--ask")
assert "Continue where you left off" in done(crash)
assert sum("CRASH" in c["message"] for c in calls()) == 1
after = read("show", "pilot")
assert after["session"] == moved["session"] and after["pid"] != process
assert "Continue where" in Path(after["session"]).read_text() and "CRASH" not in old.read_text()

# A provider may number its tool calls afresh in each answer, so two calls can carry one id. Each still sends.
adapter = home / "adapter.mjs"
adapter.write_text((Path(__file__).parents[1] / "adapters/pi.ts").read_text())
(home / "calls.mjs").write_text("""
import load from "./adapter.mjs";
const tools = {};
load({ registerTool: (tool) => { tools[tool.name] = tool; }, on() {} });
const send = (body, more) => tools.regent_send.execute("call_0", { to: "human", body, ...more })
  .catch((error) => console.log("refused", body, error.message));
for (const body of ["same note", "same note", "other note"]) await send(body);
for (const _ of [1, 2]) await send("retried note", { client_request_id: "mine" });
console.log("sent");
""")
run("new", "caller", "--", "node", str(home / "calls.mjs"))
assert "sent" in run("send", "caller", "go", "--wait")
notes = [m["body"] for m in read("_inbox", "--json")["messages"]]
assert [n for n in notes if n.endswith(" note")] == ["same note", "same note", "other note", "retried note"], notes
