"""Run unmodified harness executables with an isolated profile and scripted loopback model.

REGENT_CLAUDE_SDK may name the installed SDK module. No credential, Regent state,
project file, or settings are copied from the user's profile. The scripted tool
only writes a marker in the disposable project.

    python3 tests/live.py [claude] [pi] [codex] [opencode] [--tools] [--attach] [--FLAG...]

Several harnesses run side by side, each in a process of its own, and all of them finish.
Exits 77 when one could not run here, such as Codex inside another sandbox, and none failed.
"""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import http.server
import itertools
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

from terminal import Tui

ROOT = Path(__file__).resolve().parents[1]
BLOCKED = 77
REGENT = Path(os.environ.get("REGENT_TEST_BINARY", ROOT / "build/regent")).resolve()
seq = itertools.count()
trace = []
slow = threading.Event()
release = threading.Event()
ending = threading.Event()  # A run is cleaning up.


def script(messages):
    data = json.dumps(messages)
    if "<regent-record>" in data and "ack ALPHA" in data:
        trace.append("SEEDED")
    if "PARITY_HUMAN" in data:
        trace.append("HUMAN")
    if "PARITY_LEFTOVER" in data:
        trace.append("LEAKED")
    if "--swap" in sys.argv and "Write a brief for its next session" in json.dumps(messages[-1:]):
        trace.append("HANDOFF")
        return "Handoff proof " + str(trace.count("HANDOFF"))
    if "--swap" in sys.argv and "<regent-brief>" in data:
        trace.append("RECEIVED" + str(trace.count("HANDOFF")) if "Handoff proof " + str(trace.count("HANDOFF")) in data else "MISSING")
    if "Created your child quiet-child." in data and "PARITY_URGENT" in data:
        trace.append("PARENT_NOTICE")
    prompts = re.findall(r"PARITY_(?:ALPHA|LIMIT|SHELL|CATALOG|TOOLS|DELEGATE|GATE|STEER|BLOCK|SLOW|URGENT|OMEGA)", data)
    key = prompts[-1] if prompts else "auxiliary"
    if key == "PARITY_URGENT" and data.rfind("Continue where you left off") > data.rfind(key):
        assert "PARITY_SLOW" in data
        key = "PARITY_SLOW"
    if key == "PARITY_DELEGATE" and data.rfind("[regent reply to") > data.rfind(key):
        key = "PARITY_FINISHED"
    elif not prompts and "DELEGATED_FIXTURE" in data:
        key = "PARITY_CHILD"
    trace.append(key)
    if key == "PARITY_GATE" and "parity-proof.txt" not in data:
        return None
    if key in ("PARITY_SLOW", "PARITY_BLOCK") and not slow.is_set():
        slow.set()
        release.wait(30)
    return "ack " + key.removeprefix("PARITY_")


class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def sse(self, events):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        for event in events:
            self.wfile.write(("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode())
            self.wfile.flush()
            if "--preview" in sys.argv and "ack ALPHA" in str(event.get("delta")):
                slow.set()
                release.wait(15)

    def send_tool(self, req, answer):
        if answer == "ack SHELL":
            if getattr(self.server, "shell_called", False):
                # Restrict diagnostics to this fixture's command output.
                results = req.get("input", req.get("messages"))
                if "access denied to the daemon socket" in str(results[-1:]):
                    trace.append("SHELL_DENIED")
                return None
            self.server.shell_called = True
            names = [t.get("name") or t.get("function", {}).get("name") for t in req.get("tools", [])]
            home = self.server.project.parent / "state"
            cmd = (f'test "$REGENT_HOME" = "{home}" && "{REGENT}" send human SHELL_RECEIPT '
                   '|| echo SHELL_TRACE_failed')
            if "exec_command" in names:
                return "exec_command", dict(cmd=cmd, login=False)
            if "Bash" in names:
                return "Bash", dict(command=cmd, description="Test a scratch Regent shell")
            if "bash" in names:
                return "bash", dict(command=cmd, description="Test a scratch Regent shell")
            if "shell" in names:
                return "shell", dict(command=cmd)
            print("shell tools", names[:20], flush=True)
            return None
        if answer == "ack CATALOG":
            plan = self.server.plan
            target, args = "regent_" + plan["name"], plan["args"]
            if getattr(self.server, target, False):
                plan["seen"].append(str(req.get("messages", req.get("input"))[-1:]))
                return None
        elif answer == "ack TOOLS":
            target = "regent_send"
            args = dict(to="human", body="TOOL_RECEIPT", client_request_id="fixture-001")
        elif answer == "ack DELEGATE":
            target = "regent_create"
            args = dict(name="side", task="DELEGATED_FIXTURE", client_request_id="fixture-002")
        else:
            return None
        if getattr(self.server, target, False):
            return None
        tools = req.get("tools", [])
        names = []
        for tool in tools:
            name = tool.get("name") or tool.get("function", {}).get("name", "")
            names.append(name)
            for child in tool.get("tools", []):
                if child.get("name", "").endswith(target):
                    self.namespace = name
                    name = child["name"]
                    break
            if name.endswith(target):
                setattr(self.server, target, True)
                return name, args
        if "execute" in names and "regent (11 tools" in json.dumps(req):
            setattr(self.server, target, True)
            return "execute", dict(code="return await tools.regent." + target[7:] + "(" + json.dumps(args) + ")")
        if names:
            print("registered tools", [x for x in names if "regent" in x], names[:25], flush=True)
        return None

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if self.headers.get("Content-Encoding") == "zstd":
            import compression.zstd
            raw = compression.zstd.decompress(raw)
        request = json.loads(raw or "{}")
        if "--role-first" in sys.argv and "PARITY_" in str(request) and "count_tokens" not in self.path:
            if request.get("tools") or "Regent Thread created by" in str(request):
                self.server.roles.append(str(request).count("ROLE_FIRST_FIXTURE"))
        if "--settings" in sys.argv and "PARITY_" in str(request) and "count_tokens" not in self.path:
            self.server.settings.append({k: request[k] for k in
                                         ("model", "effort", "output_config", "reasoning", "reasoning_effort", "thinking") if k in request})
        try:
            if "count_tokens" in self.path:
                self.respond(dict(input_tokens=100))
            elif "PARITY_LIMIT" in str(request) and "Continue where you left off." not in str(request):
                trace.append("LIMITED")
                error = dict(type="rate_limit_error", message="Monthly usage limit reached")
                if self.server.harness == "codex":
                    error.update(type="usage_limit_reached", code="usage_limit_reached", plan_type="plus",
                                 resets_at=int(time.time()) + 5)
                self.send_response(400 if self.server.harness == "pi" else 429)
                self.send_header("Content-Type", "application/json")
                self.send_header("Retry-After", "1")
                self.send_header("x-should-retry", "false")
                self.end_headers()
                self.wfile.write(json.dumps({"type": "error", "error": error}).encode())
            elif "/chat/completions" in self.path:
                self.completions(request)
            elif "/responses" in self.path:
                self.codex_response(request)
            elif "/messages" in self.path:
                self.anthropic(request)
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass  # Interrupt closes the stream.

    def completions(self, req):
        text = script(req["messages"])
        index = str(next(seq))
        tool = self.send_tool(req, text)
        meta = dict(id="chatcmpl-" + index, model="fixture", created=int(time.time()))
        usage = dict(prompt_tokens=120, completion_tokens=10, total_tokens=130)
        if not req.get("stream"):
            self.respond(dict(**meta, object="chat.completion", usage=usage,
                choices=[dict(index=0, finish_reason="stop", message=dict(role="assistant", content=text))]))
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunks = [(dict(role="assistant", content=text), None), ({}, "stop")]
        if tool:
            name, args = tool
            call = dict(id="call_" + index, index=0, type="function", function=dict(name=name, arguments=json.dumps(args)))
            chunks = [(dict(role="assistant", tool_calls=[call]), None), ({}, "tool_calls")]
        for delta, reason in chunks:
            event = dict(**meta, object="chat.completion.chunk", usage=usage,
                         choices=[dict(index=0, delta=delta, finish_reason=reason)])
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
            if "--preview" in sys.argv and "ack ALPHA" in str(delta):
                self.wfile.flush()
                slow.set()
                release.wait(15)
        self.wfile.write(b"data: [DONE]\n\n")

    def codex_response(self, req):
        answer = script(req.get("input", []))
        index = str(next(seq))
        rid, mid = "resp_" + index, "msg_" + index
        response = dict(id=rid, object="response", model=req.get("model", "gpt-5.4"), status="in_progress", output=[])
        message = dict(id=mid, type="message", role="assistant", content=[], phase="final_answer", status="in_progress")
        final = {**message, "status": "completed", "content": [dict(type="output_text", text=answer, annotations=[])]}
        usage = dict(input_tokens=123, output_tokens=12, total_tokens=135)
        tool = self.send_tool(req, answer)
        if tool:
            name, args = tool
            call = dict(id="fc_" + index, type="function_call", call_id="call_" + index, name=name, arguments=json.dumps(args))
            if hasattr(self, "namespace"):
                call["namespace"] = self.namespace
            self.sse([
                dict(type="response.created", response=response),
                dict(type="response.output_item.done", output_index=0, item=call),
                dict(type="response.completed", response={**response, "status": "completed", "output": [call], "usage": usage}),
            ])
            return
        completed = {**response, "status": "completed", "output": [final], "usage": usage}
        self.sse([
            dict(type="response.created", response=response),
            dict(type="response.output_item.added", output_index=0, item=message),
            dict(type="response.output_text.delta", output_index=0, item_id=mid, content_index=0, delta=answer),
            dict(type="response.output_item.done", output_index=0, item=final),
            dict(type="response.completed", response=completed),
        ])

    def anthropic(self, req):
        answer = script(req["messages"])
        block = (dict(type="text", text=answer) if answer else
                 dict(type="tool_use", id="toolu_123", name="Write",
                      input=dict(file_path=str(self.server.project / "parity-proof.txt"), content="permitted")))
        tool = self.send_tool(req, answer)
        if tool:
            name, args = tool
            answer = None
            block = dict(type="tool_use", id=f"toolu_{next(seq):06}", name=name, input=args)
        usage = dict(input_tokens=120, output_tokens=10, cache_creation_input_tokens=0, cache_read_input_tokens=0)
        message = dict(id=f"msg_{next(seq)}", type="message", role="assistant", content=[block], usage=usage,
                       model=req["model"], stop_reason="end_turn" if answer else "tool_use", stop_sequence=None)
        if not req.get("stream"):
            self.respond(message)
            return
        delta = dict(type="text_delta", text=answer) if answer else dict(type="input_json_delta", partial_json=json.dumps(block["input"]))
        self.sse([
            dict(type="message_start", message={**message, "stop_reason": None, "content": []}),
            dict(type="content_block_start", index=0, content_block=dict(type="text", text="") if answer else {**block, "input": {}}),
            dict(type="content_block_delta", index=0, delta=delta),
            dict(type="content_block_stop", index=0),
            dict(type="message_delta", delta=dict(stop_reason=message["stop_reason"], stop_sequence=None), usage=usage),
            dict(type="message_stop"),
        ])


def until(fn, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        v = fn()
        if v:
            return v
        time.sleep(.1)
    raise AssertionError(f"timed out waiting for {fn.__name__} after {seconds}s")


@contextlib.contextmanager
def scratch(harness):
    trace.clear()
    release.clear()
    slow.clear()
    ending.clear()
    with tempfile.TemporaryDirectory(prefix="rgt-", dir="/tmp") as name, contextlib.ExitStack() as stack:
        root = Path(name).resolve()
        project = root / "project"
        project.mkdir()
        node = subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()
        path = str(Path(node).parent) + ":" + os.environ["PATH"]
        env = dict(PATH=path, LANG="en_US.UTF-8", TERM="xterm-256color",
                   HOME=str(root), TMPDIR=str(root / "tmp") + "/", REGENT_HOME=str(root / "state"),
                   REGENT_CONFIG_DIR=str(root / "settings"), REGENT_DAEMON_IDLE_SECONDS="60",
                   CLAUDE_CONFIG_DIR=str(root / "claude"), CODEX_HOME=str(root / "codex"),
                   PI_CODING_AGENT_DIR=str(root / "pi"), XDG_CONFIG_HOME=str(root / "config"),
                   XDG_STATE_HOME=str(root / "xdg"), XDG_DATA_HOME=str(root / "data"),
                   XDG_CACHE_HOME=str(root / "cache"), XDG_RUNTIME_DIR=str(root / "run"),
                   ENABLE_TOOL_SEARCH="false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", DISABLE_AUTOUPDATER="1",
                   DISABLE_TELEMETRY="1", DO_NOT_TRACK="1", PI_SKIP_VERSION_CHECK="1",
                   OPENCODE_DISABLE_AUTOUPDATE="true", OPENCODE_DISABLE_MODELS_FETCH="true")
        # Regent also finds the Rex in /Applications, which a test must never start.
        env["REGENT_REX"] = str(root / "no-rex")
        if "--rex" in sys.argv:
            from rex_live import private_server, pinned_client
            private, command, rx, isolated = stack.enter_context(private_server())
            wrapper = pinned_client(private, command, isolated)
            env.update(REGENT_REX=str(wrapper), REX_SERVER=isolated["REX_SERVER"], PATH=f"{private}:{path}")
        if "REGENT_CLAUDE_SDK" in os.environ:
            env["REGENT_CLAUDE_SDK"] = os.environ["REGENT_CLAUDE_SDK"]
        for key in ("TMPDIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "CLAUDE_CONFIG_DIR", "XDG_RUNTIME_DIR"):
            Path(env[key]).mkdir(mode=0o700)
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
            server.settings = []
            server.roles = []
            server.project = project
            server.harness = harness
            url = "http://127.0.0.1:" + str(server.server_port)
            env.update(ANTHROPIC_BASE_URL=url, ANTHROPIC_API_KEY="scratch-only")
            if harness == "opencode" or "--swap" in sys.argv:
                env["LOOP_API_KEY"] = "scratch-only"
                provider = dict(env=["LOOP_API_KEY"], package="@opencode/ai/providers/openai-compatible",
                                settings=dict(baseURL=url + "/v1"), models=dict(fixture=dict(modelID="fixture")))
                if "--settings" in sys.argv:
                    provider["models"]["alternative"] = dict(modelID="alternative")
                env["OPENCODE_CONFIG_CONTENT"] = json.dumps(dict(model="loop/fixture", providers=dict(loop=provider)))
            if harness == "codex" or "--swap" in sys.argv:
                env["LOOP_API_KEY"] = "scratch-only"
                (root / "codex/config.toml").write_text(f"""
model_provider = "loop"
model = "gpt-5.4"
check_for_update_on_startup = false
[model_providers.loop]
name = "Loop"
base_url = "{url}/v1"
env_key = "LOOP_API_KEY"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[projects."{project}"]
trust_level = "trusted"
""")
            if harness == "pi" or "--swap" in sys.argv:
                config = dict(providers={"loop": dict(api="anthropic-messages", baseUrl=url,
                    apiKey="scratch-only", models=[dict(id="claude-sonnet-4-6", name="Scripted", reasoning=False,
                    contextWindow=120000, maxTokens=2048)])})
                if "--settings" in sys.argv:
                    models = config["providers"]["loop"]["models"]
                    models[0]["reasoning"] = True
                    models[0]["maxTokens"] = 32000
                    models.append(dict(models[0], id="claude-opus-4-6"))
                    (project / ".pi").mkdir()
                    (project / ".pi/settings.json").write_text(json.dumps({"defaultThinkingLevel": "high"}))
                (root / "pi/models.json").write_text(json.dumps(config))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()

            def cli(*words, check=True, actor=None):
                variables = dict(env, REGENT_AGENT=actor) if actor else env
                result = subprocess.run([str(REGENT), *words], cwd=project, env=variables, capture_output=True, text=True, timeout=35)
                if check and result.returncode:
                    raise AssertionError(f"{words}: {result.returncode}, {result.stderr[:300]} {result.stdout[:300]}")
                return result.stdout.strip()

            cli.provider = server
            version = subprocess.run([harness, "--version"], cwd=project, env=env, capture_output=True, text=True, timeout=12)
            print(harness, version.stdout.strip(), flush=True)
            try:
                yield cli, project, env
            except Exception:
                print("provider events", trace, file=sys.stderr)
                for log in (root / "state/logs").glob("*"):
                    print(log.name, log.read_text(errors="replace")[-1200:], file=sys.stderr)
                raise
            finally:
                ending.set()
                release.set()
                cli("daemon", "stop")
                server.shutdown()
                thread.join()


def codex_sandbox(project, env):
    """Exit as blocked when Codex cannot start its own sandbox here, such as inside another one."""
    probe = subprocess.run(["codex", "sandbox", "--", "/usr/bin/true"], cwd=project, env=env, capture_output=True, text=True, timeout=12)
    if "sandbox_apply" in probe.stderr:
        print("BLOCKED: Codex sandbox cannot start here:", probe.stderr.strip()[-300:], flush=True)
        raise SystemExit(BLOCKED)
    assert not probe.returncode, probe.stderr[-600:]


def unsandboxed(item):
    """Whether Codex asks to run a command again without its sandbox. No check may allow that."""
    return "without sandbox" in item["detail"]


def check_warm(harness):
    with scratch(harness) as (r, project, env):
        extra = ["--model", "loop/claude-sonnet-4-6"] if harness == "pi" else []
        if harness == "opencode":
            extra = ["--model", "loop/fixture"]
        if "--resume" in sys.argv:
            cfg = Path(env["REGENT_CONFIG_DIR"])
            cfg.mkdir(exist_ok=True)
            (cfg / "config.toml").write_text("headless_idle_timeout_seconds=2\n")
        if "--limits" in sys.argv:
            cfg = Path(env["REGENT_CONFIG_DIR"])
            cfg.mkdir(exist_ok=True)
            (cfg / "config.toml").write_text("usage_limit_fallback_seconds=3\n")
        if "--role-first" in sys.argv:
            import harness_pty
            roles = Path(env["REGENT_CONFIG_DIR"]) / "roles"
            roles.mkdir(parents=True, exist_ok=True)
            (roles / "first.toml").write_text("instructions = 'ROLE_FIRST_FIXTURE'\n")
            extra += ["--role", "first"]
        r("new", "pilot", "-H", harness, "--permission-mode", "manual", *extra)
        if "--band" in sys.argv:
            assert harness == "claude" and "--rex" in sys.argv
            import harness_pty
            harness_pty.band(project, env, r)
            return
        if "--role-first" in sys.argv:
            harness_pty.type_first(REGENT, harness, project, env, r)
            assert r("send", "pilot", "PARITY_ALPHA", "--wait") == "ack ALPHA"
            assert r.provider.roles[-1] == 1, (harness, r.provider.roles)
            print(harness, "role present exactly once on the first typed and subsequent delivered turns", flush=True)
            return
        def show():
            return json.loads(r("show", "pilot"))
        def ask(text, *args):
            return r("send", "pilot", "PARITY_" + text, "--ask", *args)
        def expect(mid, key):
            got = r("wait", mid, "--timeout", "25")
            assert got == "ack " + key, (key, got[:500])
        if "--esc" in sys.argv:
            assert harness == "claude"
            import harness_pty
            harness_pty.prepare(harness, project, env)
            ui = harness_pty.NativeUI(REGENT, project, env, r, harness)
            try:
                ui.wait(lambda: show()["waiter"])
                interrupted = ask("SLOW")
                ui.wait(lambda: slow.is_set() and show()["begun"])
                urgent = ask("URGENT")
                ui.write(b"\x1b")
                ui.wait(lambda: json.loads(r("show", interrupted))["state"] == "Waiting", seconds=10)
                release.set()
                try:
                    ui.wait(lambda: json.loads(r("show", urgent))["state"] == "Done", seconds=9)
                except Exception:
                    print("interrupted", {k:show()[k] for k in ("busy","waiter","turn","turn_origin","begun","attached")}, json.loads(r("show",urgent))["state"], flush=True)
                    raise
                expect(urgent, "URGENT")
                assert json.loads(r("show", interrupted))["state"] == "Waiting"
                r("cancel", interrupted)
                print("claude Esc leaves the interrupted request open and wakes the next", flush=True)
            finally:
                release.set()
                ui.close()
            return
        if "--chat" in sys.argv:
            assert "--preview" in sys.argv
            with Tui(cwd=project, executable=REGENT, variables=env, rows=32, cols=109) as t:
                t.expect("pilot")
                t.send("C","Message")
                alpha = ask("ALPHA")
                try:
                    until(slow.is_set)
                    t.expect("streaming")
                    t.expect("ack ALPHA")
                    t.expect("Working")
                finally:
                    release.set()
                expect(alpha,"ALPHA")
                t.check(lambda ui: "streaming" not in ui.text and "ack ALPHA" in ui.text)
                session = show()["session"]
                t.send("PARITY_OMEGA\r","ack OMEGA")
                t.check(lambda ui: "streaming" not in ui.text and "idle" in ui.lines[0])
                assert show()["session"] == session and not show()["attached"]
                t.send("\x1b","Fleet")
                r("set","pilot","--instructions","Check chat after host exit")
                until(lambda: not show()["host"])
                t.send("C","ack OMEGA")
                assert t.text.count("ack ALPHA") == t.text.count("ack OMEGA") == 1, t.text
                assert t.text.count("PARITY_ALPHA") == t.text.count("PARITY_OMEGA") == 1, t.text
                t.send("\x1b","Fleet")
            print(harness,"chat streamed, sent and reopened after host exit with one copy of each prompt and result",flush=True)
            return
        alpha = ask("ALPHA")
        if "--preview" in sys.argv:
            try:
                until(slow.is_set)
                until(lambda: json.loads(r("list", "--json"))[0]["preview"] == "ack ALPHA", 10)
                assert not any(e["text"] == "ack ALPHA" for e in json.loads(r("history", "pilot", "--json"))["rows"])
            finally:
                release.set()
            expect(alpha, "ALPHA")
            assert not json.loads(r("list","--json"))[0]["preview"]
            print(harness, "stream preview before provider completion, cleared on final", flush=True)
            return
        expect(alpha, "ALPHA")
        if "--native" in sys.argv:
            def page():
                return json.loads(r("history", "pilot", "--native", "--json"))
            r("set", "pilot", "--instructions", "Read native transcript after idle exit")
            until(lambda: not show()["host"])
            state = page()
            source = show()
            paths = [source.get("transcript"), source.get("runtime",{}).get("database")]
            sizes = [Path(p).stat().st_size if p and Path(p).exists() else None for p in paths]
            print(harness, "native rows", [e["event"] for e in state["rows"]], state["warning"], sizes, flush=True)
            assert not state["warning"] and any(e["text"] == "ack ALPHA" and e["event"] == "text" for e in state["rows"])
            assert all("PARITY_ALPHA" not in e["text"] for e in state["rows"])
            return
        if "--receipts" in sys.argv:
            proof = json.loads(r("requests", alpha, "--json"))[0]
            assert proof["verdict"] == "read" and proof["read_at"] > 0, (harness, proof["verdict"])
            print(harness, "native read receipt", flush=True)
            return
        before = show()
        assert before["pid"] and before["host"] and before["born"]
        print(harness, "started", flush=True)
        if "--settings" in sys.argv:
            model = {"pi": "loop/claude-opus-4-6", "codex": "gpt-5.3-codex",
                     "claude": "claude-sonnet-4-6", "opencode": "loop/alternative"}[harness]
            def update(key, restart, *args):
                current = show()
                r("set", "pilot", *args)
                until(lambda: not show()["pending"])
                expect(ask(key), key)
                state = show()
                entry = r.provider.settings[-1]
                print(harness, key, "restart", state["host"] != current["host"], entry, flush=True)
                assert (current["host"] != state["host"]) == restart, (key, state["trouble"])
                assert state["session"] == before["session"] and not state["superseded"]
                return entry
            low = update("OMEGA", False, "--effort", "low")
            if harness == "codex":
                assert low["reasoning"]["effort"] == "low"
            chosen = update("ALPHA", harness in ("pi", "codex"), "--model", model, "--permission-mode", "plan")
            assert chosen["model"] == model.split("/")[-1], chosen
            cleared = update("OMEGA", harness in ("claude", "codex"), "--clear-effort")
            assert show()["effort"] == "" and show()["permission"] == "plan"
            if harness == "pi":
                assert cleared["thinking"]["budget_tokens"] > low["thinking"]["budget_tokens"]
            elif harness == "claude":
                assert low["output_config"]["effort"] == "low" and cleared["output_config"]["effort"] != "low"
            elif harness == "opencode":
                assert low["reasoning_effort"] == "low" and "reasoning_effort" not in cleared
            else:
                assert cleared.get("reasoning", {}).get("effort") != "low"
            invalid = subprocess.run([str(REGENT), "set", "pilot", "--clear-effort", "--effort", "low"],
                                     cwd=project, env=env, capture_output=True, text=True, timeout=5)
            assert invalid.returncode and "choose an effort" in invalid.stderr
            return
        if "--resume" in sys.argv:
            until(lambda: not show()["host"], seconds=20)
            if "--missing" in sys.argv:
                assert harness in ("pi", "claude")
                transcript = Path(show()["transcript"]).resolve()
                assert Path(env["HOME"]) in transcript.parents and transcript.suffix == ".jsonl"
                transcript.rename(transcript.with_suffix(".old"))
                expect(ask("OMEGA"), "OMEGA")
                after = show()
                assert after["session"] != before["session"] and after["superseded"] == [before["session"]]
                assert "SEEDED" in trace, trace
                print(harness, "replaced an unavailable session with prior turn context", flush=True)
                return
            if "--queued" in sys.argv:
                assert harness == "codex"
                from native_queue import queued
                assert set(queued(project, env, before["session"], insert=True)) == {"regent:missed", "typed-by-human"}
            mid = ask("OMEGA")
            if show()["conflict"]:
                tip = show()["tip"]
                current = Path(show()["transcript"]).stat()
                raise AssertionError(("incorrect external writer hold", tip, current.st_size, current.st_mtime_ns))
            expect(mid, "OMEGA")
            after = show()
            assert before["session"] == after["session"] and before["host"] != after["host"], harness
            assert not after["superseded"]
            if "--queued" in sys.argv:
                until(lambda: not show()["host"], seconds=20)
                leftover = queued(project, env, before["session"])
                assert "regent:missed" not in leftover and "LEAKED" not in trace, trace
                assert "typed-by-human" in leftover or "HUMAN" in trace, (trace, leftover)
                print(harness, "reclaimed queued input before resume", flush=True)
            print(harness, "cold resume on the same native session", flush=True)
            return
        if "--swap" in sys.argv:
            assert harness == "claude"
            for n, target in enumerate(("pi", "codex", "opencode", "claude"), 1):
                options = {"pi": ["-m", "loop/claude-sonnet-4-6"], "opencode": ["-m", "loop/fixture"]}
                r("set", "pilot", "--brief", "-H", target, *options.get(target, []))
                expect(ask("OMEGA"), "OMEGA")
                after = show()
                assert after["id"] == before["id"] and after["dir"] == before["dir"]
                assert after["harness"] == target and after["session"] != before["session"]
                assert "RECEIVED" + str(n) in trace and after["backup"] is None, trace
                print(before["harness"], "briefed", target, flush=True)
                before = after
            return
        if "--catalog" in sys.argv:
            from catalog import exercise
            exercise(r, ask, show, until, harness)
            return
        if "--limits" in sys.argv:
            mid = ask("LIMIT")
            try:
                until(lambda: show()["paused"], seconds=210)
            except AssertionError:
                print("last state", show()["turns"][-2:], show()["trouble"], file=sys.stderr)
                raise
            r("daemon", "restart")
            expect(mid, "LIMIT")
            assert show()["paused"] is None and trace.count("PARITY_LIMIT") == 1, trace
            assert show()["session"] == before["session"]
            print(harness, "usage limit and continuation through restart", flush=True)
            return
        if "--shell" in sys.argv:
            if harness == "codex":
                codex_sandbox(project, env)
            mid = ask("SHELL")
            allowed, refused = [], []
            def answered():
                a = show()
                for item in a["approvals"]:
                    assert "SHELL_RECEIPT" in item["detail"], item["tool"]
                    again = harness == "codex" and (allowed or unsandboxed(item))
                    (refused if again else allowed).append(item["detail"])
                    r("deny" if again else "approve", item["id"])
                return not a["turn"] and not a["busy"]
            until(answered)
            assert not refused, ("Codex asked for more than the one sandboxed command", refused)
            expect(mid, "SHELL")
            messages = json.loads(r("_inbox", "--json"))["messages"]
            hits = [m["from"] for m in messages if m["body"] == "SHELL_RECEIPT"]
            if harness == "codex":
                assert not hits, "the shell reached the daemon, so it ran outside Codex's sandbox"
                assert "SHELL_DENIED" in trace, "the command's result shows no denial at the daemon's socket"
                print(harness, "workspace-write shell denied at socket as expected", flush=True)
            else:
                assert hits == [before["id"]], (harness, hits)
                print(harness, "native shell sent one message as its Thread", flush=True)
            if "--tools" not in sys.argv:
                return
        if "--tools" in sys.argv:
            mid = ask("TOOLS")
            if harness == "codex":
                item, = until(lambda: json.loads(r("show", "pilot"))["approvals"])
                assert item["tool"].endswith("regent_send") and "TOOL_RECEIPT" in item["detail"]
                r("approve", item["id"])
            expect(mid, "TOOLS")
            items = json.loads(r("inbox", "--json"))["messages"]
            hits = [m for m in items if m["body"] == "TOOL_RECEIPT" and m["from"] == before["id"]]
            assert len(hits) == 1, items
            print(harness, "agent tool delivered one authenticated note", flush=True)
            mid = ask("DELEGATE")
            if harness == "codex":
                item, = until(lambda: json.loads(r("show", "pilot"))["approvals"])
                assert item["tool"].endswith("regent_create") and "DELEGATED_FIXTURE" in item["detail"]
                r("approve", item["id"])
            expect(mid, "FINISHED")
            side = json.loads(r("show", "side"))
            assert side["parent"] == before["id"] and side["harness"] == harness
            assert "PARITY_CHILD" in trace and "PARITY_FINISHED" in trace
            print(harness, "created child and resumed to answer after its Reply", flush=True)
        if harness == "claude":
            request = ask("GATE")
            def approval():
                return json.loads(r("inbox", "--json"))["approvals"]
            item, = until(approval)
            assert item["tool"] == "Write"
            assert not (project / "parity-proof.txt").exists()
            r("daemon", "restart")
            assert approval()[0]["id"] == item["id"]
            with Tui(cwd=project, executable=REGENT, variables=env) as t:
                t.expect_approval("pilot", "Write", "parity-proof.txt")
            r("send", "pilot", "PARITY_STEER", "--mode", "steer")
            until(lambda: not show()["pending"])
            time.sleep(.3)
            r("approve", item["id"])
            expect(request, "STEER")
            assert (project / "parity-proof.txt").read_text() == "permitted"
            print(harness, "steered at tool boundary after daemon restart and approved", flush=True)
        if harness in ("pi", "codex", "opencode"):
            req = ask("BLOCK")
            assert slow.wait(12)
            r("daemon", "restart")
            r("set", "pilot", "--effort", "off" if harness == "pi" else "low")
            r("send", "pilot", "PARITY_STEER", "--mode", "steer")
            until(lambda: not show()["pending"])
            time.sleep(.25)
            release.set()
            expect(req, "STEER")
            slow.clear()
            release.clear()
            print(harness, "steered after daemon restart", flush=True)
        request = ask("SLOW")
        assert slow.wait(20)
        urgent = ask("URGENT", "--now")
        expect(urgent, "URGENT")
        release.set()
        expect(request, "SLOW")
        if harness in ("codex", "opencode"):
            history = json.loads(r("history", "pilot", "--json", "--limit", "128"))
            reclaimed = [e for e in history["rows"] if e["event"] == "reclaimed" and e["message"] == request]
            assert len(reclaimed) == 1 and reclaimed[0]["detail"] == "read", (harness, reclaimed)
            print(harness, "confirmed interrupted input in native server history", flush=True)
        expect(ask("OMEGA"), "OMEGA")
        after = show()
        for field in ("host", "session", "pid"):
            assert before[field] == after[field], field
        print(harness, "interrupted, retried and continued with same host, pid and session", flush=True)
        if "--attach" in sys.argv or "--rex" in sys.argv:
            import harness_pty
            def quiet():
                assert "PARENT_NOTICE" in trace, trace
            harness_pty.exercise(REGENT, harness, project, env, r, quiet)
        if "--rex" in sys.argv:
            start = show()
            flags = ["--idle-wake", "hook"] if harness == "claude" else []
            r("attach", "pilot", "--no-focus", *flags)
            try:
                until(lambda: show()["attached"] and show()["block"].startswith("block:"))
                if harness == "claude":
                    until(lambda: show()["waiter"])
                expect(ask("ALPHA"), "ALPHA")
            finally:
                r("detach", "pilot")
            until(lambda: not show()["attached"])
            assert show()["session"] == start["session"]
            if harness in ("codex", "opencode"):
                assert show()["pid"] == start["pid"] and show()["host"] == start["host"]
            expect(ask("OMEGA"), "OMEGA")
            print(harness, "received in private Rex pane and resumed", flush=True)


def combined(codes):
    """The exit code for several runs. One that could not run here is no pass, and no failure of Regent's either."""
    codes = set(codes) - {0}
    return 0 if not codes else BLOCKED if codes == {BLOCKED} else 1


def stop(number, frame):
    """End by way of every cleanup. One that has begun goes on, whatever signal comes."""
    if not ending.is_set():
        ending.set()
        sys.exit(128 + number)


def main(args):
    flags = [arg for arg in args if arg.startswith("--")]
    names = [arg for arg in args if arg not in flags] or ["claude"]
    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, stop)
    if len(names) == 1:
        check_warm(names[0])
        return 0
    runs = []

    # Only the main thread takes signals, so none comes between a start and its place in `runs`.
    def one(name):
        run = subprocess.Popen([sys.executable, __file__, name, *flags], stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, text=True, errors="replace")
        runs.append(run)
        if ending.is_set():
            run.terminate()
        out = run.communicate()[0]
        verdict = {0: "passed", BLOCKED: "BLOCKED"}.get(run.returncode, f"FAILED with exit code {run.returncode}")
        print(f"{out}{name} {verdict}\n", flush=True)
        return run.returncode

    with ThreadPoolExecutor(len(names)) as pool:
        try:
            return combined(pool.map(one, names))
        finally:
            # Some still run only after a signal. The pool then waits until they have cleaned up.
            for run in runs:
                run.terminate()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
