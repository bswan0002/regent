"""Real pi with a scripted model: skills through native expansion, an extension that delays,
handles, rewrites and asks, and tool calls that share one id. Run: python3 tests/live_pi.py"""
import itertools
import json
import os
from pathlib import Path
import re
import signal
import socket
import sys
import threading
from urllib.parse import urlsplit

import live
from live import scratch, until

EXTENSION = r"""
export default function (pi) {
  pi.on("input", async (event, ctx) => {
    if (event.source !== "rpc") return;
    if (event.text.includes("CASE_HANDLED")) return { action: "handled" };
    if (event.text.includes("CASE_ASK")) await ctx.ui.confirm("Fixture question", "Go on?");
    if (event.text.includes("CASE_LATE") && !globalThis.waited) {
      globalThis.waited = true;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (event.text.includes("CASE_REWRITE")) return { action: "transform", text: event.text + " REWRITTEN" };
    if (event.text.includes("CASE_ALONE")) setTimeout(() => pi.sendUserMessage("CASE_OWN run"), 1200);
  });
}
"""
seen = []
block, release = threading.Event(), threading.Event()
own, own_release = threading.Event(), threading.Event()


def script(messages):
    """Answer with the last case named, and hold the first CASE_BLOCK until released."""
    data = json.dumps(messages)
    seen.append(data)
    case = (re.findall(r"CASE_[A-Z]+", data) or ["none"])[-1]
    if data.rfind("Continue where you left off") > data.rfind(case):
        return "ack CONTINUED"
    if case == "CASE_BLOCK" and not block.is_set():
        block.set()
        release.wait(20)
    if case == "CASE_OWN":
        own.set()
        own_release.wait(20)
    return "ack " + case


def send_tool(model, req, answer):
    """In answer to each CASE_TOOL, one call of regent_send, always the same."""
    if answer == "ack CASE_TOOL" and "tool_result" not in json.dumps(req["messages"][-1:]):
        return "regent_send", dict(to="human", body="TOOL_NOTE")


def anthropic(model, req, answer=live.Model.anthropic):
    """Answer CASE_MUTE with an empty message."""
    if not req.get("stream") or "CASE_MUTE" not in json.dumps(req["messages"][-1:]):
        return answer(model, req)
    usage = dict(input_tokens=1, output_tokens=1)
    model.sse([
        dict(type="message_start", message=dict(id="msg_mute", type="message", role="assistant", content=[],
                                                usage=usage, model=req["model"], stop_reason=None, stop_sequence=None)),
        dict(type="message_delta", delta=dict(stop_reason="end_turn", stop_sequence=None), usage=usage),
        dict(type="message_stop"),
    ])


class NotLoopback(Exception):
    pass


def preflight(model, project, env):
    """Refuse a Thread unless the model its pi would run is ours, on 127.0.0.1. Without a model or a default
    pi picks a real provider."""
    folder = Path(env["PI_CODING_AGENT_DIR"])
    chosen = {}
    for file in (folder / "settings.json", project / ".pi/settings.json"):
        if file.exists():
            chosen.update(json.loads(file.read_text()))
    name = model or "/".join(chosen.get(key) or "" for key in ("defaultProvider", "defaultModel"))
    provider, _, wanted = name.partition("/")
    ours = json.loads((folder / "models.json").read_text())["providers"].get(provider, {})
    urls = [m.get("baseUrl", ours.get("baseUrl")) for m in ours.get("models", []) if m["id"] == wanted]
    if len(urls) != 1 or urlsplit(urls[0] or "").hostname != "127.0.0.1":
        raise NotLoopback(f"{name!r} is not a model of the scripted provider")


live.script = script
live.Model.anthropic = anthropic
live.Model.send_tool = send_tool


def main():
    with scratch("pi") as (r, project, env):
        for name, extra in (("probe", ""), ("steered", ""), ("hidden", "disable-model-invocation: true\n")):
            folder = project / ".pi/skills" / name
            folder.mkdir(parents=True)
            (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: A probe\n{extra}---\nWORD_{name.upper()}\n")
        extension = project / "fixture.ts"
        extension.write_text(EXTENSION)
        roles = Path(env["REGENT_CONFIG_DIR"]) / "roles"
        roles.mkdir(parents=True, exist_ok=True)
        args = ["--extension", str(extension), "--skill", str(project / ".pi/skills")]
        (roles / "fixture.toml").write_text(f"harness = 'pi'\nmodel = 'loop/claude-sonnet-4-6'\n[launch]\nargs = {json.dumps(args)}\n")
        # Only the scripted provider has a key.
        del env["ANTHROPIC_API_KEY"]

        def show(ref="pilot"):
            return json.loads(r("show", ref))

        def new(name, role):
            """Every Thread here starts with this. A Thread launches no pi before its first Message."""
            r("new", name, "--role", role)
            preflight(show(name)["model"], project, env)

        new("pilot", "fixture")

        def send(body, *skills, mode=("--ask",)):
            marks = []
            for name in skills:
                at = body.index("@" + name)
                marks.append(dict(kind="skill", harness="pi", target=name, start=at, end=at + len(name) + 1,
                                  path=str(project / ".pi/skills" / name / "SKILL.md")))
            home = Path(env["REGENT_HOME"])
            pointer = home / "endpoint"
            with socket.socket(socket.AF_UNIX) as stream:
                stream.connect(pointer.read_text() if pointer.exists() else str(home / "api.sock"))
                frame = dict(words=["send", "pilot", body, *mode], cwd=str(project), pid=os.getpid(), mentions=marks)
                stream.sendall(json.dumps(frame).encode() + b"\n")
                reply = json.loads(stream.makefile("rb").readline())
            assert not reply["code"], reply
            return reply["output"].strip()

        def expect(mid, answer):
            got = r("wait", mid, "--timeout", "25")
            assert got == "ack " + answer, (answer, got[:400])

        def prompts():
            """The text of each user message in pi's own session file."""
            rows = [json.loads(line) for line in Path(show()["session"]).read_text().splitlines()]
            return ["".join(p.get("text", "") for p in row["message"]["content"])
                    for row in rows if row["type"] == "message" and row["message"]["role"] == "user"]

        first = send("@probe CASE_FIRST", "probe")
        expect(first, "CASE_FIRST")
        saved = prompts()[-1]
        assert saved.startswith('<skill name="probe" location="') and "WORD_PROBE" in saved, saved[:300]
        assert saved.endswith("CASE_FIRST") and show(first)["verdict"] == "read"
        assert "WORD_PROBE" in seen[-1]
        print("pi expanded the leading skill and its receipt is read", flush=True)

        several = send("CASE_SEVERAL Use @probe then @hidden", "probe", "hidden")
        expect(several, "CASE_SEVERAL")
        assert "WORD_" not in prompts()[-1] and "skills/hidden/SKILL.md" in prompts()[-1]
        before = show()

        held = send("CASE_BLOCK")
        assert block.wait(15)
        steer = send("@steered CASE_STEER", "steered", mode=("--mode", "steer"))
        until(lambda: not show()["pending"])
        r("daemon", "restart")
        release.set()
        expect(held, "CASE_STEER")
        assert "WORD_STEERED" in prompts()[-1] and show(steer)["verdict"] == "read"
        print("pi expanded a steered skill across a daemon restart", flush=True)

        asked = send("CASE_ASK")
        expect(asked, "CASE_ASK")
        dialogs = lambda: [i for i in json.loads(r("_inbox", "--json"))["items"] if i["kind"] == "dialog" and not i["resolved"]]
        assert "confirm: Fixture question" in dialogs()[0]["summary"]
        handled = send("CASE_HANDLED")
        assert not dialogs()
        until(lambda: show(handled)["state"] == "Waiting")
        assert show(handled)["verdict"] == "read"
        r("cancel", handled)
        expect(send("CASE_REWRITE"), "CASE_REWRITE")
        assert prompts()[-1].endswith("REWRITTEN")
        print("an extension asked, handled and rewrote without stopping pi", flush=True)

        late = send("CASE_LATE")
        until(lambda: not show()["pending"] and show()["turn"])
        urgent = send("CASE_URGENT", mode=("--ask", "--now"))
        expect(urgent, "CASE_URGENT")
        # pi saved the input before the second abort reached it, so it is continued, never sent twice.
        expect(late, "CONTINUED")
        assert sum("CASE_LATE" in p for p in prompts()) == 1
        print("an abort before the run started was not lost, and its input was sent once", flush=True)

        def during_own_run(body):
            """Regent hands pi this Request while an extension's run is under way."""
            own.clear()
            own_release.clear()
            expect(send("CASE_ALONE"), "CASE_ALONE")
            until(lambda: not show()["busy"] and not show()["turn"])
            host = show()["host"]
            os.kill(host, signal.SIGSTOP)
            try:
                assert own.wait(10)
                mid = send(body)
                until(lambda: any(a["op"] == "prompt" for a in show()["pending"]))
            finally:
                os.kill(host, signal.SIGCONT)
            until(lambda: not show()["pending"])
            assert show()["turn"] == [mid] and not own_release.is_set()
            own_release.set()
            return mid

        expect(during_own_run("CASE_TALK"), "CASE_TALK")
        mute = during_own_run("CASE_MUTE")
        until(lambda: show(mute)["state"] != "Running")
        assert show(mute)["state"] == "Waiting", show(mute)["reply"]
        r("cancel", mute)
        print("an extension's run did not answer a Request that pi took meanwhile", flush=True)

        own_release.set()
        expect(send("CASE_ALONE"), "CASE_ALONE")
        until(lambda: any(p == "CASE_OWN run" for p in prompts()))
        until(lambda: not show()["busy"])
        expect(send("CASE_LAST"), "CASE_LAST")
        after = show()
        for field in ("host", "session", "pid"):
            assert before[field] == after[field], field
        print("the extension's own run ended and the next Request was answered, same process and session", flush=True)

        live.seq = itertools.repeat(7)
        for _ in range(2):
            expect(send("CASE_TOOL"), "CASE_TOOL")
        ids = re.findall(r'"toolCallId": ?"([^"]+)"', Path(show()["session"]).read_text())
        assert ids == ["toolu_000007"] * 2, ids
        notes = [m["body"] for m in json.loads(r("_inbox", "--json"))["messages"]]
        assert notes.count("TOOL_NOTE") == 2, notes
        print("two tool calls with one id each sent their Message", flush=True)

        # This role names no model, so its Thread keeps the one pi chose.
        (roles / "plain.toml").write_text("harness = 'pi'\n")
        settings = Path(env["PI_CODING_AGENT_DIR"]) / "settings.json"
        asked = len(seen)
        for name, default in (("none", None), ("half", dict(defaultProvider="loop")),
                              ("real", dict(defaultProvider="anthropic", defaultModel="claude-opus-5-5"))):
            if default:
                settings.write_text(json.dumps(default))
            try:
                new(name, "plain")
            except NotLoopback:
                refused = show(name)
                assert not refused["host"] and not refused["pid"] and not refused["born"], refused
                r("archive", name)
            else:
                raise AssertionError(f"{name}: no refusal without a loopback default")
        assert len(seen) == asked
        print("no pi starts without a loopback model", flush=True)
        settings.write_text(json.dumps(dict(defaultProvider="loop", defaultModel="claude-sonnet-4-6")))
        new("plain", "plain")
        expect(r("send", "plain", "CASE_LAST", "--ask"), "CASE_LAST")
        assert show("plain")["model"] == "loop/claude-sonnet-4-6" == show()["model"], show("plain")["model"]
        print("a Thread with no model kept the one pi runs", flush=True)

        # Refused for want of a key: the Request fails with pi's reason.
        models = Path(env["PI_CODING_AGENT_DIR"]) / "models.json"
        config = json.loads(models.read_text())
        config["providers"]["loop"]["apiKey"] = "$REGENT_FIXTURE_NO_SUCH_KEY"
        models.write_text(json.dumps(config))
        new("broke", "fixture")
        refused = r("send", "broke", "CASE_REFUSED", "--ask")
        until(lambda: show(refused)["state"] == "Failed")
        print("refused:", show(refused)["reply"][:160], show("broke")["trouble"][:80], flush=True)


if __name__ == "__main__":
    main()
