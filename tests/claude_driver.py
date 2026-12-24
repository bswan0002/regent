"""Claude's host against a scripted SDK, with the shapes of Claude Code 2.1.357."""
import json
import os
from scratch import config, home, read, run, until
from mentions import select

sdk = home / "sdk.mjs"
sdk.write_text(r"""
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
const home = process.env.REGENT_HOME, name = process.env.REGENT_AGENT
const log = (key, value) => appendFileSync(`${home}/log-${name}`, JSON.stringify({ [key]: value }) + "\n")
const plan = () => JSON.parse(readFileSync(`${home}/plan`, "utf8"))
const wait = async ready => { while (!ready()) await new Promise(resolve => setTimeout(resolve, 20)) }
export function query({ prompt, options }) {
  const session = options.resume || options.sessionId
  log("options", { args: options.extraArgs, system: options.systemPrompt.append, resume: options.resume, model: options.model })
  const first = plan().commands
  let commands = first, closed = false, cut
  async function* messages() {
    const result = (text, more) => ({ type: "result", subtype: "success", result: text, ...more })
    if (options.resume && existsSync(`${home}/forget`)) {
      for await (const _ of prompt) {
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [`No conversation found with session ID: ${session}`] }
        throw new Error("Claude Code process exited with code 1")
      }
    }
    for await (const msg of prompt) {
      log("prompt", [msg.message.content, msg.priority])
      // A new session's prompt starts with a record of earlier ones.
      const text = msg.message.content.split("\n\n").at(-1)
      yield { type: "system", subtype: "init", session_id: session, skills: plan().skills,
        model: options.model || (existsSync(`${home}/default`) ? "new-default" : "first-default") }
      const use = (tool, input, more) => options.canUseTool(tool, input, { toolUseID: tool, ...more })
      if (text.includes("ask me")) {
        const asked = await use("AskUserQuestion", { questions: [{ question: "Which database?", options: [{ label: "sqlite" }, { label: "pg" }] }] })
        yield result(asked.behavior + " " + asked.message)
      } else if (text.includes("plan it")) {
        const asked = await use("ExitPlanMode", { plan: "1. Do it." })
        yield result(asked.behavior + " " + asked.message)
      } else if (text.includes("sign in")) {
        const answer = await options.onElicitation({ serverName: "github", message: "Sign in", url: "https://example.com" })
        yield result(answer.action)
      } else if (text.includes("approve me")) {
        const suggestions = text.includes("rule") ? [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls:*" }], behavior: "allow", destination: "localSettings" }] : undefined
        yield result(JSON.stringify((await use("Bash", { command: text.includes("rule") ? "ls" : "pwd" }, { suggestions })).updatedPermissions))
      } else if (text.includes("cut by a steer")) {
        yield result("", { subtype: "error_during_execution", is_error: true, errors: [], terminal_reason: "aborted_streaming" })
        await new Promise(resolve => setTimeout(resolve, 400))
        yield result("the whole answer", { terminal_reason: "completed" })
      } else if (text.includes("hold on")) {
        cut = undefined
        yield { type: "assistant", message: { content: [{ type: "text", text: "holding" }] } }
        await wait(() => closed || cut || existsSync(`${home}/go`))
        if (closed) return
        yield cut ? result("", { subtype: "error_during_execution", is_error: true, errors: [], terminal_reason: "aborted_tools" }) : result("held")
      } else yield result("ok")
    }
  }
  return Object.assign(messages(), {
    initializationResult: async () => ({ commands: first }),
    reloadSkills: async () => { if (plan().broken) throw new Error("no reload"); commands = plan().commands; return { skills: [] } },
    supportedCommands: async () => commands,
    async interrupt() { cut = true; log("control", "interrupt") },
    async setModel(value) { log("model", value) },
    async setPermissionMode(value) { log("permission", value) },
    async applyFlagSettings(value) { log("flags", value) },
    close() { if (!closed) log("control", "close"); closed = true },
  })
}
""")
os.environ["REGENT_CLAUDE_SDK"] = str(sdk)
os.environ.pop("CLAUDE_CODE_EFFORT_LEVEL", None)  # It pins the effort until the next launch.
CLEAR = dict(name="clear", builtin=True)
DEBUG = dict(name="debug", builtin=True)
BASE = [dict(name="probe"), dict(name="acme:long"), dict(name="short", aliases=["acme:tool", "nick"]), DEBUG]


def world(commands, skills, **more):
    (home / "plan").write_text(json.dumps(dict(commands=commands, skills=skills, **more)))


def seen(key, name="pilot"):
    lines = (home / f"log-{name}").read_text().splitlines()
    return [row[key] for row in map(json.loads, lines) if key in row]


def answer(mid):
    return run("wait", mid, "--timeout", "15")


def deliver(body, *skills, thread="pilot"):
    mid = select(home, home, thread, body, "claude", *skills)
    assert answer(mid) == "ok"
    return seen("prompt", thread)[-1][0]


SKILLS = ["probe", "acme:long", "acme:tool", "nick", "debug", "clear"]
world([*BASE, dict(name="clear")], SKILLS)
roles = config / "roles"
roles.mkdir(exist_ok=True)
(roles / "terse.toml").write_text("instructions='role text'\n[launch]\nargs=['--append-system-prompt','Be terse.','--agent','helper']\n")
run("new", "pilot", "-H", "claude", "--role", "terse", "--permission-mode", "manual")

# Before the first turn only Claude's own mark tells a command from a skill.
text = deliver("@debug this", "debug")
assert text.startswith("[regent ") and "Load each one" in text, text
text = deliver("@probe for the word", "probe")
assert text.startswith("/probe [regent ") and "@probe" not in text and "Load each one" not in text, text
options = seen("options")[0]
assert options["args"] == {"agent": "helper"}, options["args"]
assert "role text" in options["system"] and options["system"].endswith("\n\nBe terse."), options["system"][-80:]

# The last turn listed them, and Claude marks one of its own that is a skill.
assert deliver("@debug this", "debug").startswith("/debug ")
assert deliver("@clear the table", "clear").startswith("/clear ")
assert deliver("@acme:long name", "acme:long").startswith("/acme:long ")
assert deliver("@acme:tool by its full name", "acme:tool").startswith("/acme:tool ")
for body, *skills in [("@nick is only an alias", "nick"), ("@gone is no command", "gone"),
                      ("use @probe later", "probe"), ("@probe and @debug", "probe", "debug")]:
    assert deliver(body, *skills).startswith("[regent "), body

# The skill is removed. The last turn still names it, and /clear is Claude's own again.
world([*BASE, CLEAR], SKILLS)
assert deliver("@clear the table", "clear").startswith("[regent ")
world([*BASE, CLEAR], ["probe", "debug"])
assert deliver("@probe once more", "probe").startswith("/probe ")
world([*BASE, dict(name="probe", builtin=True)], ["probe"])
assert deliver("@probe is two commands", "probe").startswith("[regent ")
world(BASE, ["debug"])
deliver("plain")
assert deliver("@probe is a command, no skill", "probe").startswith("[regent ")
world(BASE, SKILLS, broken=True)
deliver("plain")
assert deliver("@probe cannot be checked", "probe").startswith("[regent ")
world(BASE, SKILLS)

# A steer cannot carry a command.
held = run("send", "pilot", "hold on", "--ask")
until(lambda: read("show", "pilot")["begun"])
note = select(home, home, "pilot", "@probe too", "claude", "probe", flags=("--mode", "steer"))
until(lambda: not read("show", "pilot")["pending"])
(home / "go").touch()
assert answer(held) == "held"
until(lambda: "@probe" not in seen("prompt")[-1][0] and "too" in seen("prompt")[-1][0])
assert seen("prompt")[-1][0].startswith("[regent ") and seen("prompt")[-1][1] == "next", seen("prompt")[-1]
(home / "go").unlink()
until(lambda: not read("show", "pilot")["busy"])
print("skills run as commands only when current and unambiguous", flush=True)

# Requests for a person are denied at once, and are no approval.
def items(kind="dialog"):
    return [i for i in read("inbox")["items"] if i["kind"] == kind]


said = answer(run("send", "pilot", "ask me", "--ask"))
assert said.startswith("deny ") and "in their inbox" in said, said
item, = items()
assert "Which database? (sqlite / pg)" in item["summary"] and not read("inbox")["approvals"]
said = answer(run("send", "pilot", "plan it", "--ask"))
assert "Stop here" in said, said
item, = items()
assert "1. Do it." in item["summary"] and "--permission-mode" in item["how"], item
assert answer(run("send", "pilot", "sign in", "--ask")) == "cancel"
item, = items()
assert "github: Sign in\nhttps://example.com" in item["summary"], item
run("new", "side", "-H", "claude", "--parent", "pilot", "--permission-mode", "manual")
said = answer(run("send", "side", "ask me", "--ask"))
assert "regent_ask" in said and len(items()) == 1, said
run("send", "pilot", "thanks", "--ask")
assert not items()
print("dialogs denied and put in the inbox", flush=True)

for body, expected in [("approve me with a rule", [dict(type="addRules", rules=[dict(toolName="Bash", ruleContent="ls:*")], behavior="allow", destination="session")]),
                       ("approve me", [dict(type="addRules", rules=[dict(toolName="Bash")], behavior="allow", destination="session")])]:
    mid = run("send", "pilot", body, "--ask")
    approval, = until(lambda: read("inbox")["approvals"])
    run("approve", approval["id"], "--session")
    assert json.loads(answer(mid)) == expected

# An end that a steer caused is not the turn's end. One we asked for is.
assert answer(run("send", "pilot", "cut by a steer", "--ask")) == "the whole answer"
held = run("send", "pilot", "hold on", "--ask")
until(lambda: read("show", "pilot")["begun"])
urgent = run("send", "pilot", "now", "--ask", "--now")
assert answer(urgent) == "ok"
(home / "go").touch()
assert answer(held) == "held"
print("session permissions, a steered cut and an interrupt", flush=True)

before = read("show", "pilot")
run("set", "pilot", "--model", "opus", "--permission-mode", "plan", "--effort", "low")
until(lambda: not read("show", "pilot")["pending"])
assert (seen("model"), seen("permission"), seen("flags")) == (["opus"], ["plan"], [dict(effortLevel="low")])
assert read("show", "pilot")["host"] == before["host"]

# Claude no longer has the conversation, and says so in a result.
run("set", "pilot", "--instructions", "new text")
until(lambda: not read("show", "pilot")["host"])
(home / "forget").touch()
assert answer(run("send", "pilot", "after the loss", "--ask")) == "ok"
after = read("show", "pilot")
assert after["session"] != before["session"] and after["superseded"] == [before["session"]], after["superseded"]
assert "could not be resumed" in seen("prompt")[-1][0]
print("settings applied live, and a lost session replaced", flush=True)

# A turn is interrupted before its Claude is closed, which works on for a while.
(home / "go").unlink(missing_ok=True)
run("send", "pilot", "hold on")
until(lambda: read("show", "pilot")["begun"])
had = len(seen("control"))
run("stop", "pilot")
until(lambda: not read("show", "pilot")["host"])
assert seen("control")[had:] == ["interrupt", "close"], seen("control")[had:]
print("a stop interrupts the turn, then closes Claude", flush=True)

# A Thread that names no model keeps the one its first turn ran on, whatever the default becomes.
run("new", "plain", "-H", "claude")
run("new", "named", "-H", "claude", "--model", "opus")
for name, model in [("plain", "first-default"), ("named", "opus")]:
    assert answer(run("send", name, "hello", "--ask")) == "ok"
    assert read("show", name)["model"] == model, read("show", name)["model"]
assert "model" not in seen("options", "plain")[0]
(home / "default").touch()
run("set", "plain", "--instructions", "new text")
until(lambda: not read("show", "plain")["host"])
(home / "forget").unlink(missing_ok=True)
assert answer(run("send", "plain", "again", "--ask")) == "ok"
assert seen("options", "plain")[1]["model"] == read("show", "plain")["model"] == "first-default"
print("a Thread keeps the first model its Claude reports", flush=True)
