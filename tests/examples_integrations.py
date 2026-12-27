"""Run the shipped create-in, nudge, summary, layout and chat-zoom examples as a user installs them.

Everything but the model is real: the daemon runs the scripts, and layouts and
chat-zoom draw in a private Rex server.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

from scratch import cli, config, home, read, run, until

EXAMPLES = Path(__file__).resolve().parents[1] / "docs/user/examples"
# The login shell stand-in puts this first on the daemon's PATH, as a profile would.
login = Path(os.environ["HOME"]) / "login"


def install():
    for part in ("hooks", "layouts", "rex", "roles"):
        shutil.copytree(EXAMPLES / part, config / part)
    login.mkdir()
    (login / "regent").symlink_to(cli)
    shutil.copy(EXAMPLES / "bin/regent-create-in", login)


def project(name, text=""):
    root = home / name
    root.mkdir()
    run("project", "add", "--name", name, str(root))
    with (config / f"projects/{name}.toml").open("a") as out:
        out.write(text)
    return root


def no_hook_failures():
    assert not [i for i in read("inbox", "--all")["items"] if i["kind"] == "hook"]


def create_in():
    install()
    role = config / "roles/implementor.toml"
    text = role.read_text()
    assert "regent create-in <project>" in text
    role.write_text(text.replace("<your implementor model>", "scripted"))
    alpha = project("alpha")
    project("beta", '\n[defaults]\nharness = "claude"\nmodel = "beta-model"\n')
    run("create", "--name", "impl", "--role", "implementor", cwd=alpha)
    impl = read("show", "alpha:impl")
    assert impl["harness"] == "claude" and "orchestrator" in impl["instructions"]

    def hand(*words):
        return run("send", "alpha:impl", "sh: regent create-in " + " ".join(words) + " || echo exit=$?", "--wait")

    def made(*words):
        out = hand(*words, "--json")
        assert out.startswith("{"), out
        return json.loads(out)

    # The agent answers at once: the work is not its own to wait for.
    first = made("beta", "'Fix the bug.'")
    assert run("wait", first["request"], "--timeout", "10s").endswith("Fix the bug.")
    main = read("show", "beta:beta-main")
    child = read("show", first["id"])
    assert main["creator"] == impl["id"] and not main["parent"] and main["model"] == "beta-model", main
    assert child["parent"] == main["id"] and child["creator"] == impl["id"] and child["project"] == "beta", child
    # Next time it finds beta-main. A flag after the task goes to create.
    made("beta", "'Add a test.'", "--name", "tests")
    assert read("show", "beta:tests")["parent"] == main["id"]
    assert sorted(t["name"] for t in read("list", "--project", "beta")) == ["beta-main", "general-1", "tests"]

    # The Reply wakes beta-main, with word of who created the child.
    heard = home / "prompts-beta-main"
    until(lambda: heard.exists() and "heard:" in heard.read_text())
    assert "Created your child general-1." in heard.read_text() and "impl" in heard.read_text(), heard.read_text()
    assert not read("show", "alpha:impl")["servedRequest"]

    # Failures stop the script, before it creates anything.
    before = len(read("list", "--all"))
    unknown = hand("missing", "'No such project.'")
    assert "missing" in unknown and "exit=1" in unknown, unknown
    refused = hand("beta")
    assert "give a project and a task" in refused and "exit=1" in refused
    assert len(read("list", "--all")) == before

    # An archived orchestrator is not reused.
    run("archive", "beta:beta-main", "--force")
    third = made("beta", "'Start over.'")
    again = read("show", "beta:beta-main")
    assert again["id"] != main["id"] and read("show", third["id"])["parent"] == again["id"]


def nudge():
    install()
    (config / "config.toml").write_text("""request_attention_after_seconds = 1
turn_silent_after_seconds = 2
[hooks.post-attention]
nudge = "hooks/nudge-stalled.sh"
""")
    state = Path(os.environ["XDG_STATE_HOME"]) / "regent-examples/nudge-stalled"

    def mail(thread, text):
        return [m for m in read("show", thread)["messages"] if m["to"] == read("show", thread)["id"] and text in m["body"]]

    run("new", "lead", "-H", "none")
    # A quiet turn: the nudge steers into it, and the agent finishes.
    quick = read("create", "--name", "quick", "--parent", "lead", "await steer")
    until(lambda: read("show", quick["request"])["state"] == "Done", 15)
    reply = run("wait", quick["request"])
    assert "steered" in reply and "your turn has gone quiet" in reply and quick["request"] in reply, reply
    # The hook sends first, and then writes down what it did.
    def noted(request, step):
        return (state / request).exists() and (state / request).read_text().startswith(step)

    until(lambda: noted(quick["request"], "nudge "))
    assert not mail("lead", "stalled again")

    # Idle with an open Request, then a quiet turn: one nudge, one word to the parent.
    slow = read("create", "--name", "slow", "--parent", "lead", "-H", "none", "Fix the login bug.")
    request = slow["request"]
    until(lambda: mail("slow", "has stalled"))
    note, = mail("slow", "has stalled")
    assert "haven't Replied" in note["body"] and "login bug" not in note["body"] and note["kind"] == "Note", note
    assert note["from"] != "human"
    run("next", "slow")
    until(lambda: mail("lead", "stalled again"), 12)
    told, = mail("lead", "stalled again")
    assert "Your child slow" in told["body"] and request in told["body"], told
    until(lambda: noted(request, "escalate "))

    # After that the item waits for the human, whatever stalls again.
    run("send", "slow", "Go on.", "--mode", "steer")
    time.sleep(3)
    run("daemon", "restart")
    time.sleep(3)
    assert len(mail("slow", "has stalled")) == 1 and len(mail("lead", "stalled again")) == 1
    assert read("show", request)["state"] not in ("Done", "Failed", "Cancelled")
    assert any(i["request"] == request for i in read("_inbox")["items"])
    no_hook_failures()


def summary():
    install()
    (config / "config.toml").write_text('[hooks.post-request-start]\nsummarize = "hooks/summarize-request.sh"\n')
    fake = login / "claude"
    fake.write_text(f"""#!/bin/sh
cd {home}
env | cut -d= -f1 | grep '^REGENT_' > model-env; printf '%s\\n' "$@" > model-argv; cat > model-stdin; echo call >> model-calls
cat model-says
""")
    fake.chmod(0o700)
    says = home / "model-says"
    says.write_text(json.dumps(dict(structured_output=dict(summary="Build the prototype"))))

    def calls():
        log = home / "model-calls"
        return len(log.read_text().splitlines()) if log.exists() else 0

    def item(request):
        return read("requests", request)[0]

    def hook_ran(thread):
        until(lambda: (h := read("show", thread)["hooks"]) and all(x["ended"] for x in h))

    task = 'A redesign is wanted.\n\nBuild "the" prototype: $(touch nope) \\n.'
    first = read("create", "--name", "first", "-H", "none", task)["request"]
    until(lambda: item(first)["summary"])
    assert item(first)["summary"] == "Build the prototype"
    assert (home / "model-stdin").read_text().strip() == f"<task>\n{task}\n</task>"
    names = (home / "model-env").read_text().splitlines()
    assert not {"REGENT_HOOK_CREDENTIAL", "REGENT_HOME", "REGENT_STATE_DIR", "REGENT_CLI", "REGENT_CONFIG_DIR"} & set(names), names
    argv = (home / "model-argv").read_text().splitlines()
    assert argv[:6] == ["-p", "--model", "haiku", "--safe-mode", "--tools", ""], argv
    # The agent sees the task, and never the summary.
    prompt = run("next", "first", "--prompt")
    assert 'Build "the" prototype' in prompt and "Build the prototype" not in prompt

    # It asks about a new Thread's task only, and only when that has no summary.
    given = read("create", "--name", "given", "-H", "none", "--summary", "Given", "work")["request"]
    run("send", "given", "more work", "--ask")
    run("new", "other", "-H", "none", "--parent", "first")
    run("ask", "which?", actor="other")
    hook_ran("given")
    hook_ran("first")
    assert calls() == 1 and item(given)["summary"] == "Given"

    # The first line stays when the model gives nothing usable. The failure is reported.
    says.write_text('{"result":"I cannot."}')
    bad = read("create", "--name", "bad", "-H", "none", "Try this")["request"]
    until(lambda: any(i["kind"] == "hook" for i in read("_inbox")["items"]))
    assert calls() == 2 and not item(bad)["summary"]


def rex():
    from rex_live import private_server
    install()
    with private_server() as (root, command, _, env):
        # Every rex the examples, the layouts and Regent run reaches this server only.
        wrapper = login / "rex"
        wrapper.write_text(f"""#!/bin/sh
if [ "$1" = -S ]; then [ "$2" = '{env["REX_SERVER"]}' ] || exit 95; shift 2; fi
exec '{command[0]}' -S '{env["REX_SERVER"]}' --autostart=false "$@"
""")
        wrapper.chmod(0o700)
        os.environ.update(REX_SERVER=env["REX_SERVER"], REGENT_REX=str(wrapper), TMPDIR=env["TMPDIR"])
        os.environ["PATH"] = f"{login}:{os.environ['PATH']}"
        sleeper = ["--json", "--", "/bin/sleep", "300"]

        def rx(*args):
            return json.loads(subprocess.check_output([*command, *args], env=env, cwd=root, text=True, timeout=10))

        opened = rx("new", "examples", "--shell=none", "-c", str(root), *sleeper)
        session, window = opened["session_id"], opened["initial_windows"][0]["window_id"]
        origin = opened["initial_windows"][0]["block_ids"][0]
        # A pane beside the origin, so zoom hides something, and a tab after its tab.
        rx("split", "-s", session, "-b", origin, "--shell=none", "--focus=false", *sleeper)
        rx("window", "new", "-s", session, "after", "--shell=none", "--focus=false", *sleeper)

        def call(method, **args):
            raw = subprocess.check_output([*command, "api", "call", "-s", session, method,
                                           json.dumps(dict(session_id=session, **args))],
                                          env=env, cwd=root, text=True, timeout=10)
            return json.loads(raw or "{}")

        def windows():
            return call("session.view")["windows"]

        def here():
            return next(w for w in windows() if w["window_id"] == window)

        def layer_of(block):
            return next((w, l) for w in windows() for l in w["layers"] if block in [b["block_id"] for b in l["blocks"]])

        def splits(node):
            if not node.get("split"):
                return []
            s = node["split"]
            return [s, *splits(s["before"]), *splits(s["after"])]

        try:
            work = project("work", '\n[defaults]\nharness = "claude"\n')
            (config / "roles/floater.toml").write_text(f'layout = "{config}/layouts/float.sh"\n')
            (config / "config.toml").write_text("[layouts]\n" + "".join(
                f'{n} = "layouts/{n}.sh"\n' for n in ("float-minimized", "split", "tab-after-origin")))
            for name, focus in (("float", True), ("float-minimized", True), ("split", True), ("tab-after-origin", False)):
                bot = f"work:{name}"
                # A role names the first by its path, and the rest are named layouts.
                run("new", name, *(["--role", "floater"] if name == "float" else []), cwd=work)
                how = [] if name == "float" else ["--layout", name]
                before = [w["window_id"] for w in windows()]
                call("session.focus_block", block_id=origin)
                why = run("attach", bot, *how, fail=True)
                assert "No origin" in why, why
                assert len(windows()) == len(before) and not read("show", bot)["attached"]
                run("attach", bot, *how, "--rex-block", origin, "--focus" if focus else "--no-focus", timeout=40)
                block = until(lambda: read("show", bot)["block"])
                shown, layer = layer_of(block)
                focused = here()["focused_block_id"]
                if name == "float":
                    assert shown["window_id"] == window and layer["kind"] == "floating", layer
                    assert layer["bounds"] == [.1, .1, .8, .8] and focused == block, layer
                elif name == "float-minimized":
                    assert shown["window_id"] == window and layer["state"] == "minimized", layer
                    assert layer["bounds"] == [.5, .05, .48, .9] and focused == origin, (layer, focused)
                elif name == "split":
                    s = next(s for s in splits(layer["layout"]) if s["after"].get("block_id") == block)
                    assert s["direction"] == "horizontal" and s["ratio"] == .6 and s["before"]["block_id"] == origin, s
                    assert focused == block
                else:
                    order = [w["window_id"] for w in windows()]
                    assert shown["label"] == name and order[order.index(window) + 1] == shown["window_id"], order
                    assert [w for w in order if w != shown["window_id"]] == before
                    assert call("session.view")["active_window_id"] == window
                assert run("send", bot, "end", "--wait", timeout=30) == "from the TUI"
                until(lambda: not read("show", bot)["attached"])
                until(lambda: [w["window_id"] for w in windows()] == before
                      and block not in [b["block_id"] for w in windows() for l in w["layers"] for b in l["blocks"]])
                (home / "tui-done").unlink(missing_ok=True)
                print("private Rex", name, "placed, focused, answered and closed", flush=True)

            def zoomed():
                w = here()
                return w.get("zoomed_block_id") or w.get("tiled_zoomed_block_id")

            # Chat runs the script itself: it zooms for a visit, and undoes only its own zoom.
            from terminal import Tui
            zoom = config / "rex/chat-zoom.sh"
            (config / "config.toml").write_text(f"[tui]\nchat_enter = '{zoom}'\nchat_leave = '{zoom}'\n")
            call("session.focus_block", block_id=origin)
            for already in (False, True):
                if already:
                    call("session.zoom_block", block_id=origin, zoom=True)
                assert zoomed() == (origin if already else None)
                with Tui(cwd=work, REX_BLOCK=origin) as t:
                    t.expect("split")
                    t.send("C", "Message")
                    until(lambda: (t.pump(), zoomed() == origin)[1])
                    t.send("\x1b", "Fleet")
                    until(lambda: (t.pump(), zoomed() == (origin if already else None))[1])
                    assert "failed" not in t.text, t.text
                assert zoomed() == (origin if already else None)
            print("private Rex chat-zoom zoomed for a visit and kept a zoom it found", flush=True)
        finally:
            run("daemon", "stop")


dict(create_in=create_in, nudge=nudge, summary=summary, rex=rex)[sys.argv[1]]()
