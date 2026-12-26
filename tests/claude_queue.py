"""Claude's own queue of inputs: which turn read which one. The order is that of Claude Code 2.1.357."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
from scratch import cli, home, read, run, until

sdk = home / "sdk.mjs"
sdk.write_text(r"""
import { appendFileSync, existsSync } from "node:fs"
export function query({ prompt, options }) {
  const session = options.resume || options.sessionId, home = process.env.REGENT_HOME
  const out = [], inbox = [], nap = () => new Promise(resolve => setTimeout(resolve, 20))
  let wake, closed, running, own
  const emit = message => { out.push(message); wake?.() }
  const life = (state, m) => emit({ type: "command_lifecycle", state, command_uuid: m.uuid })
  const log = text => appendFileSync(home + "/log", text + "\n")
  const stop = tasks => options.hooks.Stop[0].hooks[0]({ background_tasks: tasks })
  void (async () => { for await (const m of prompt) { inbox.push(m); life("queued", m); log("got " + last(m)) } })()
  const last = m => m.message.content.trim().split("\n").at(-1)
  void (async () => {
    while (!closed) {
      if (!inbox.length) { await nap(); continue }
      if (own) {
        // A finished background task opens a turn that no input started.
        own = false
        emit({ type: "system", subtype: "init", session_id: session })
        await stop([])
        emit({ type: "result", subtype: "success", result: "review complete" })
        continue
      }
      const m = inbox.shift(), text = last(m), ids = [m.uuid]
      running = { cut: false }
      life("started", m)
      emit({ type: "system", subtype: "init", session_id: session, user_message_uuids: ids })
      log("ran " + text)
      if (text.startsWith("HOLD")) while (!closed && !running.cut && !existsSync(home + "/go")) await nap()
      if (text === "REVIEW") { own = true; await stop([{ type: "local_agent" }]) }
      const cut = running.cut
      running = undefined
      emit(cut ? { type: "result", subtype: "error_during_execution", is_error: true, errors: ["cut"], terminal_reason: "aborted_streaming", user_message_uuids: ids }
        : { type: "result", subtype: "success", result: `answer to ${text}`, user_message_uuids: ids })
      life(cut ? "cancelled" : "completed", m)
    }
  })()
  return {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (!out.length) await new Promise(resolve => { wake = resolve })
        while (out.length) yield out.shift()
      }
    },
    async interrupt({ cancelQueued } = {}) {
      const cancelled = cancelQueued ? inbox.splice(0) : []
      for (const m of cancelled) life("cancelled", m)
      if (running) running.cut = true
      return { still_queued: inbox.map(m => m.uuid), cancelled: cancelled.map(m => m.uuid) }
    },
    close() { closed = true; wake?.() },
  }
}
""")
os.environ["REGENT_CLAUDE_SDK"] = str(sdk)


def log():
    return (home / "log").read_text().splitlines() if (home / "log").exists() else []


def wait(mid):
    return run("wait", mid, "--timeout", "12")


# A steer that Claude has not read when the turn ends runs next, ahead of the next Request.
run("new", "bot")
first = run("send", "bot", "HOLD first", "--ask")
until(lambda: "ran HOLD first" in log())
note = run("send", "bot", "STEER", "--mode", "steer")
until(lambda: "got STEER" in log())
second = run("send", "bot", "SECOND", "--ask")
(home / "go").touch()
assert wait(first) == "answer to HOLD first"
assert wait(second) == "answer to SECOND", wait(second)
assert log().count("ran STEER") == 1 and read("requests", second)[0]["verdict"] == "read"
assert read("show", note)["read_at"], "the note was settled as unread"
(home / "go").unlink()

# Claude hands back its background work just as the next prompt arrives.
review = run("send", "bot", "REVIEW", "--ask")
until(lambda: read("show", review)["state"] == "Waiting")
third = run("send", "bot", "THIRD", "--ask")
assert wait(third) == "answer to THIRD", wait(third)
assert wait(review) == "review complete"

# An interrupt takes the queued steer back. It comes once, in a turn of its own.
held = run("send", "bot", "HOLD again", "--ask")
until(lambda: "ran HOLD again" in log())
run("send", "bot", "TAKEN", "--mode", "steer")
until(lambda: "got TAKEN" in log())
urgent = run("send", "bot", "URGENT", "--ask", "--now")
assert wait(urgent) == "answer to URGENT", wait(urgent)
(home / "go").touch()
wait(held)
until(lambda: "ran TAKEN" in log())
until(lambda: not read("show", "bot")["turn"] and not read("show", "bot")["busy"])
assert log().count("ran TAKEN") == 1, log()
print("each result answers the input it read", flush=True)

# A host waits for a store that it cannot reach for now, and has nothing to serve once it is gone.
# The daemon of a long path listens elsewhere, and the store says where.
for name in ["state", "s" * 80]:
    with tempfile.TemporaryDirectory(prefix="rgt-gone-", dir="/tmp") as folder:
        store = Path(folder).resolve() / name
        env = dict(os.environ, REGENT_HOME=str(store), REGENT_CONFIG_DIR=str(store / "config"))

        def there(*args):
            return subprocess.run([cli, *args], env=env, cwd=folder, capture_output=True, text=True, timeout=20, check=True).stdout.strip()
        there("new", "bot")
        there("send", "bot", "hello", "--wait")
        host = json.loads(there("show", "bot", "--json"))["host"]
        daemon = json.loads(there("daemon", "status", "--json"))["pid"]

        def alive():
            state = subprocess.run(["ps", "-o", "stat=", "-p", str(host)], capture_output=True, text=True).stdout.strip()
            return bool(state) and not state.startswith("Z")
        assert daemon > 1 and host > 1 and alive()
        # Both are this store's own. A stopped daemon would close the host itself.
        os.kill(daemon, signal.SIGKILL)
        try:
            os.chmod(folder, 0)
            time.sleep(1)
            assert alive(), "the host waits for a store that it may not read for now"
        finally:
            os.chmod(folder, 0o700)
        there("send", "bot", "hello again", "--wait")
        assert json.loads(there("show", "bot", "--json"))["host"] == host and alive(), "the host serves the next daemon"
        daemon = json.loads(there("daemon", "status", "--json"))["pid"]
        assert daemon > 1
        os.kill(daemon, signal.SIGKILL)
        time.sleep(.5)
        assert alive(), "the host waits for its daemon to come back"
        shutil.rmtree(store)
        until(lambda: not alive(), 12)
print("a host outlasts a store it cannot reach, and ends when the store is removed", flush=True)
