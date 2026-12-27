// The Agent SDK must own the Claude process for its whole lifetime. This host only
// translates the SDK stream and callbacks. The daemon chooses what to do with them.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { findClaude, launchArgs } from "./claude-launch.mjs"

// Node version managers may have prepended their own bin directory.
if (process.env.REGENT_LAUNCH_PATH) {
  process.env.PATH = process.env.REGENT_LAUNCH_PATH
  delete process.env.REGENT_LAUNCH_PATH
}
const { REGENT_HOME: home, REGENT_CLI: cli, REGENT_THREAD_ID: actor, REGENT_RUN: run } = process.env
if (!home || !cli || !actor || !run) throw new Error("missing launch identity")
function endpoint() {
  if (Buffer.byteLength(home) < 80) return join(home, "api.sock")
  const path = readFileSync(join(home, "endpoint"), "utf8")
  if (!/^\/tmp\/regent-[0-9a-f-]{36}\/api\.sock$/.test(path)) throw new Error("invalid daemon endpoint")
  return path
}

// Only a store known to be missing is gone. One that cannot be reached for now can come back.
// The lock is there from a store's first start, and a store half deleted, or made anew, lacks it.
function storeGone() {
  try { statSync(join(home, "daemon.lock")) } catch (error) { return ["ENOENT", "ENOTDIR"].includes(error.code) }
  return false
}

async function call(verb, input = "") {
  const frame = JSON.stringify({ protocol: 1, words: [verb], actor, run, pid: process.pid, input }) + "\n"
  for (;;) {
    const response = await new Promise(resolve => {
      let path
      try { path = endpoint() } catch (error) {
        if (error.code) return resolve(null)
        throw error
      }
      const socket = createConnection(path)
      let data = ""
      socket.setEncoding("utf8")
      socket.setTimeout(10_000, () => socket.destroy())
      socket.on("connect", () => socket.write(frame))
      socket.on("data", chunk => { data += chunk })
      socket.on("error", () => socket.destroy())
      socket.on("close", () => resolve(data.endsWith("\n") ? data : null))
    })
    if (response) {
      const reply = JSON.parse(response)
      if (reply.code) throw new Error(reply.error)
      return JSON.parse(reply.output)
    }
    // There may be no daemon for a while, but without its store none will return.
    if (storeGone()) throw new Error("the store is gone")
    await sleep(100)
  }
}

let ack = 0, number = 0, active = false, background = false, interrupted = false, closing = false
const events = [], decisions = new Map(), wakeups = new Set()
let childClosed = Promise.resolve(), effortPinned = false, stderrTail = "", lost = ""
const emit = (op, text = "", id = "", data = "") => events.push({ op, text, id, data })
// Numbered when sent, so that an event can still go ahead of others.
const pulse = event => call("_pulse", JSON.stringify({ ack, ...(event && { ...event, number: event.number ??= ++number }) }))

// Claude can run a turn of its own, or a steer that came too late, while the next prompt waits in its
// queue. It names the inputs that each turn read: `prompt` is the one the daemon waits for, `queued`
// those that Claude has not read, and `running` whether it is in any turn.
let prompt = "", running = false, named = false
const queued = new Set()
const read = (id, row = "") => { queued.delete(id); emit("read", row, id) }
const pending = []
/** @type {any} */
let wake
async function* input() {
  while (!closing) {
    if (!pending.length) await new Promise(resolve => { wake = resolve })
    while (pending.length) yield pending.shift()
  }
}

// Rejects when Claude does not answer a control request.
function within(promise, what, ms = 10_000) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Claude did not answer ${what}`)), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

// The skills that the last turn opened with, and the commands Claude has not marked as its own.
let sessionSkills
const custom = new Set()
const note = commands => { for (const c of commands) if (!c.builtin) custom.add(c.name) }

// Whether `/name` runs the skill its author selected. Claude keeps a removed skill in its list until
// a reload, and the same name can then be a built-in: `/clear` would drop the conversation.
async function runsAsCommand(q, name) {
  try {
    note((await within(q.initializationResult(), "with its commands")).commands)
    await within(q.reloadSkills(), "the skill reload")
    const commands = await within(q.supportedCommands(), "with its commands")
    note(commands)
    const named = commands.filter(c => c.name === name)
    // A claude.ai skill's full name can be an alias. A plain alias can belong to something else.
    const found = named.length || !name.includes(":") ? named : commands.filter(c => c.aliases?.includes(name))
    if (found.length !== 1) return false
    if (found[0].builtin && (!sessionSkills || custom.has(found[0].name))) return false
    return sessionSkills?.includes(name) ?? true
  } catch (error) {
    console.error(String(error))
    return false
  }
}

// Requests for a person that are no approval, in words the human can read in the inbox.
const DIALOGS = {
  AskUserQuestion: input => (Array.isArray(input.questions) ? input.questions : []).map(q => {
    const labels = (Array.isArray(q?.options) ? q.options : []).map(o => o?.label).filter(Boolean)
    return `${q?.question || ""}${labels.length ? ` (${labels.join(" / ")})` : ""}`
  }).join("\n"),
  ExitPlanMode: input => String(input.plan || ""),
}

function canUseTool(tool, input, context) {
  const id = context.toolUseID || randomUUID()
  return new Promise(resolve => {
    const withdraw = () => {
      if (!decisions.delete(id)) return
      emit("withdraw", "", id)
      resolve({ behavior: "deny", message: "Withdrawn", interrupt: true })
    }
    decisions.set(id, action => {
      context.signal?.removeEventListener("abort", withdraw)
      decisions.delete(id)
      resolve(action.op === "deny"
        ? { behavior: "deny", message: action.text || "Denied", toolUseID: id }
        : { behavior: "allow", updatedInput: input, toolUseID: id,
            ...(action.op === "session" && { updatedPermissions: context.suggestions?.length
              ? context.suggestions.map(rule => ({ ...rule, destination: "session" }))
              : [{ type: "addRules", rules: [{ toolName: tool }], behavior: "allow", destination: "session" }] }) })
    })
    if (Object.hasOwn(DIALOGS, tool)) emit("dialog", tool, id, DIALOGS[tool](input).slice(0, 2000))
    else emit("approval", tool, id, JSON.stringify(input))
    if (context.signal?.aborted) withdraw()
    else context.signal?.addEventListener("abort", withdraw, { once: true })
  })
}

async function observe(query) {
  let error, reset, preview = "", lastPreview = 0
  try {
    for await (const msg of query) {
      if (closing) break
      if (msg.type === "command_lifecycle" && msg.command_uuid) {
        named = true
        if (msg.state === "started") { running = true; read(msg.command_uuid) }
        // An interrupted turn's own prompt is cancelled too, after Claude read it.
        if (["cancelled", "discarded", "refused"].includes(msg.state) && queued.delete(msg.command_uuid)) emit("dropped", "", msg.command_uuid)
      }
      if (msg.type === "system" && msg.subtype === "init") {
        session = msg.session_id
        sessionSkills = msg.skills
        emit("session", session)
        if (msg.model) emit("model", msg.model)
        for (const id of msg.user_message_uuids || []) if (queued.has(id)) read(id)
        if (!prompt || !named || !queued.has(prompt)) emit(active ? "begun" : "autonomous")
        active = running = true
      }
      if (msg.type === "system" && msg.subtype === "background_tasks_changed") {
        background = !!msg.tasks?.length
        emit("background", "", "", JSON.stringify(msg.tasks || []))
      }
      if (msg.type === "system" && msg.subtype === "commands_changed") note(msg.commands || [])
      if (msg.type === "rate_limit_event" && msg.rate_limit_info?.status === "rejected" && msg.rate_limit_info.resetsAt) {
        reset = msg.rate_limit_info.resetsAt * 1000
      }
      if (msg.type === "stream_event" && !msg.parent_tool_use_id) {
        const event = msg.event
        if (event.type === "content_block_start") { preview = ""; lastPreview = 0 }
        if (event.type === "content_block_delta" && event.delta.type === "text_delta" && preview.length < 32768) {
          preview += event.delta.text
          if (Date.now() - lastPreview >= 100) {
            lastPreview = Date.now()
            emit("preview", preview)
          }
        }
      }
      if (msg.type === "assistant") {
        if (msg.parent_tool_use_id) continue
        for (const id of msg.user_message_uuids || [msg.user_message_uuid]) {
          if (id) read(id, msg.uuid || "")
        }
        if (msg.error) error = msg.error
        for (const part of msg.message.content) {
          if (part.type === "text") emit("text", part.text)
          if (part.type === "tool_use") {
            if (part.name === "ScheduleWakeup") wakeups.add(part.id)
            emit("tool", part.name, part.id, JSON.stringify(part.input))
          }
        }
      }
      if (msg.type === "user" && !msg.parent_tool_use_id && msg.uuid) read(msg.uuid, msg.uuid)
      if (msg.type === "user" && !msg.parent_tool_use_id && Array.isArray(msg.message?.content)) {
        for (const part of msg.message.content) {
          if (part.type !== "tool_result") continue
          if (wakeups.delete(part.tool_use_id)) emit("scheduled", "", "", String(msg.tool_use_result?.scheduledFor || 0))
          emit("tool-end", part.is_error ? "tool failed" : "tool complete", part.tool_use_id)
        }
      }
      if (msg.type === "result") {
        // A steer can cut a response short. Only an interrupt we sent ends the turn that way.
        if (!interrupted && ["aborted_streaming", "aborted_tools"].includes(msg.terminal_reason)) continue
        lost = msg.errors?.find(text => text.startsWith("No conversation found")) || ""
        if (lost) break
        const detail = msg.result || msg.errors?.join("\n") || ""
        const status = msg.api_error_status
        const failed = msg.is_error || msg.subtype !== "success" || status === 429 || status === 529
        const limit = error === "rate_limit" || status === 429 && (!error || error === "unknown")
        const op = interrupted ? "interrupted" : !failed ? "final" : limit ? "limit" : "failed"
        for (const id of msg.user_message_uuids || [msg.user_message_uuid]) if (queued.has(id)) read(id)
        running = false
        // Which prompt it answers, for a daemon that may have sent the next one by now.
        const own = !interrupted && (!prompt || named && queued.has(prompt))
        // Claude runs a steer that missed this turn next, before we could take it back.
        if (!own) {
          // An older Claude does not name them, so nobody can tell.
          for (const id of queued) if (named) read(id); else if (id !== prompt) emit("unknown", "", id)
          queued.clear()
        }
        emit(op, detail || error || "", own ? "own" : prompt, op === "limit" ? String(Number.isSafeInteger(reset) ? reset : 0) : error || "")
        if (!own) prompt = ""
        active = !!prompt
        interrupted = false
        error = reset = undefined
      }
    }
    if (!closing) emit("gone", lost || "Claude stream ended")
  } catch (error) {
    // A failed resume can be on stderr alone. The daemon replaces the session when it sees this.
    lost ||= stderrTail.match(/No conversation found.*/)?.[0]
    if (!closing) emit("gone", lost || String(error))
  }
}

async function start({ agent: a, instructions }) {
  const { query } = await import(process.env.REGENT_CLAUDE_SDK || "@anthropic-ai/claude-agent-sdk")
  const path = findClaude(process.env.PATH)
  if (!path) throw new Error("claude is missing from PATH")
  /** @type {NodeJS.ProcessEnv} */
  const env = { CLAUDE_CODE_ARTIFACT: "1", ...process.env }
  if (a.effort) delete env.CLAUDE_CODE_EFFORT_LEVEL
  effortPinned = !!env.CLAUDE_CODE_EFFORT_LEVEL
  const role = launchArgs(a.args)
  const { "append-system-prompt": extra, ...extraArgs } = role.extraArgs
  const q = query({ prompt: input(), options: {
    cwd: a.dir, pathToClaudeCodeExecutable: path, includePartialMessages: true,
    ...(a.born ? { resume: a.session } : { sessionId: a.session }),
    ...(a.model && { model: a.model }), ...(a.effort && { effort: a.effort }),
    ...role, extraArgs, permissionMode: a.permission === "manual" ? "default" : a.permission,
    allowDangerouslySkipPermissions: a.permission === "bypassPermissions",
    systemPrompt: { type: "preset", preset: "claude_code", append: extra ? `${instructions}\n\n${extra}` : instructions },
    settingSources: ["user", "project", "local"], canUseTool,
    env,
    hooks: {
      SessionStart: [{ hooks: [async input => {
        if (!["compact", "clear"].includes(input.source)) return {}
        const additionalContext = await call("_context", input.source)
        return additionalContext ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } } : {}
      }] }],
      SubagentStart: [{ hooks: [async input => { emit("subagent-start", "", input.agent_id); return {} }] }],
      SubagentStop: [{ hooks: [async input => { emit("subagent-end", "", input.agent_id); return {} }] }],
      Stop: [{ hooks: [async input => { emit("holds", "", "", JSON.stringify(input.background_tasks ?? null)); return {} }] }],
    },
    mcpServersDelivery: "initialize",
    mcpServers: { regent: { command: cli, args: ["_tools"],
      env: { REGENT_HOME: home, REGENT_THREAD_ID: actor, REGENT_RUN: run } } },
    allowedTools: ["mcp__regent__*"],
    onElicitation: async request => {
      emit("dialog", "MCP elicitation", "", `${request.serverName}: ${request.message}${request.url ? `\n${request.url}` : ""}`.slice(0, 2000))
      return { action: "cancel" }
    },
    onUserDialog: async request => {
      emit("dialog", "Claude dialog", "", String(request.dialogKind || ""))
      return { behavior: "cancelled" }
    },
    spawnClaudeCodeProcess({ command, args, env, cwd, signal }) {
      const child = spawn("/bin/sh", ["-c", '"$0" _begin $$ && exec "$@"', cli, command, ...args],
        { cwd: cwd || a.dir, env: { ...env, REGENT_HOME: home, REGENT_THREAD_ID: actor, REGENT_RUN: run }, signal, stdio: "pipe" })
      // Claude flushes the last transcript entries on exit. Handing back
      // the session before close makes that write look like another client.
      childClosed = new Promise(resolve => child.once("close", resolve))
      child.stderr.on("data", data => {
        stderrTail = (stderrTail + data).slice(-2000)
        process.stderr.write(data)
      })
      return child
    },
  }})
  void observe(q)
  return q
}

const config = await call("_hello")
// It shares this group, sees the pipe close when this host is gone, and then ends what is left of the group.
spawn("/bin/sh", ["-c", `trap '' TERM; exec "$0" _guard "$1" --pipe`, cli, `${home}/hosts/${run}.lock`],
  { stdio: ["pipe", "ignore", "ignore"] }).on("error", () => {}).unref()
let q, session = config.agent.session
try {
  q = await start(config)
  let idle = 0
  for (;;) {
    const event = events[0]
    if (event?.op === "gone") { q.close(); await childClosed }
    const action = await pulse(event)
    if (event) events.shift()
    if (event?.op === "gone" || action.op === "closed") break
    if (action.seq > ack) {
      idle = 0
      switch (action.op) {
        case "prompt": case "steer": {
          if (action.op === "steer" && !active) {
            // The turn ended first. Say so ahead of its final, which would settle this unread.
            events.unshift({ op: "dropped", text: "", id: action.data, data: "" })
            break
          }
          // Claude takes no command into a running turn, so a steer or a turn it started has the text.
          const { selected = [], native = "" } = action.skills || {}
          const command = native && action.op === "prompt" && !active && await runsAsCommand(q, selected[0].target)
          const content = command && !active ? native : action.text
          active = true
          queued.add(action.data)
          if (action.op === "prompt") prompt = action.data
          pending.push({ type: "user", session_id: session, uuid: action.data, priority: action.op === "steer" ? "next" : "later",
            message: { role: "user", content }, parent_tool_use_id: null })
          wake?.()
          break
        }
        case "allow": case "session": case "deny":
          decisions.get(action.id)?.(action)
          break
        case "settings": {
          const settings = JSON.parse(action.data)
          try {
            if (settings.model_changed) await within(q.setModel(settings.model), "the model change")
            if (settings.permission_changed) await within(q.setPermissionMode(settings.permission === "manual" ? "default" : settings.permission), "the permission change")
            if (settings.effort_changed) {
              if (effortPinned) throw new Error("CLAUDE_CODE_EFFORT_LEVEL takes effect at launch")
              await within(q.applyFlagSettings({ effortLevel: settings.effort }), "the effort change")
            }
          } catch (error) {
            emit("deferred", String(error))
          }
          break
        }
        case "interrupt":
          // Whatever Claude has not read goes back to the inbox, so it must not run here as well.
          interrupted = active
          if (active) {
            const receipt = await within(q.interrupt({ cancelQueued: true }), "the interrupt")
            // Cancelled between two turns, the prompt gets no result.
            if (!interrupted || running || !receipt?.cancelled?.includes(prompt)) break
          }
          emit("interrupted")
          prompt = ""
          active = interrupted = false
          break
        case "close":
          // Claude works on for seconds after a close, past a call that it can no longer ask about.
          if (active || background) {
            interrupted = active
            await within(q.interrupt({ cancelQueued: true }), "the interrupt", 2_000).catch(error => console.error(String(error)))
          }
          closing = true
          wake?.()
          q.close()
          emit("gone")
          break
        default: throw new Error("unknown SDK action " + action.op)
      }
      ack = action.seq
    } else if (!events.length) {
      await sleep(active || idle++ < 8 ? 40 : 200)
    }
  }
} catch (error) {
  console.error(String(error))
  closing = true
  wake?.()
  q?.close()
  await childClosed
  emit("gone", String(error))
  for (const event of events) await pulse(event).catch(() => {})
} finally {
  closing = true
  wake?.()
  q?.close()
}
