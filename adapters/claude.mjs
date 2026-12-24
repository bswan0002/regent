// The Agent SDK must own the Claude process for its whole lifetime. This host only
// translates the SDK stream and callbacks. The daemon chooses what to do with them.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, existsSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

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

async function call(verb, input = "") {
  const frame = JSON.stringify({ protocol: 1, words: [verb], actor, run, pid: process.pid, input }) + "\n"
  for (;;) {
    const response = await new Promise(resolve => {
      const socket = createConnection(endpoint())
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
    if (!existsSync(home)) throw new Error("the store is gone")
    await sleep(100)
  }
}

let ack = 0, number = 0, active = false, interrupted = false, closing = false
const events = [], decisions = new Map(), wakeups = new Set()
let childClosed = Promise.resolve(), effortPinned = false
const emit = (op, text = "", id = "", data = "") => events.push({ number: ++number, op, text, id, data })
const pending = []
let wake
async function* input() {
  while (!closing) {
    if (!pending.length) await new Promise(resolve => { wake = resolve })
    while (pending.length) yield pending.shift()
  }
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
        : { behavior: "allow", updatedInput: input, toolUseID: id })
    })
    emit("approval", tool, id, JSON.stringify(input))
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
        if (msg.state === "started") emit("read", "", msg.command_uuid)
        if (["cancelled", "discarded", "refused"].includes(msg.state)) emit("dropped", "", msg.command_uuid)
      }
      if (msg.type === "system" && msg.subtype === "init") {
        emit("session", msg.session_id)
        emit(active ? "begun" : "autonomous")
        active = true
      }
      if (msg.type === "system" && msg.subtype === "background_tasks_changed") {
        emit("background", "", "", JSON.stringify(msg.tasks || []))
      }
      if (msg.type === "rate_limit_event" && msg.rate_limit_info?.status === "rejected") {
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
          if (id) emit("read", msg.uuid || "", id)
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
      if (msg.type === "user" && !msg.parent_tool_use_id && msg.uuid) emit("read", msg.uuid, msg.uuid)
      if (msg.type === "user" && Array.isArray(msg.message?.content)) {
        for (const part of msg.message.content) {
          if (part.type !== "tool_result") continue
          if (wakeups.delete(part.tool_use_id)) emit("scheduled", "", "", String(msg.tool_use_result?.scheduledFor || 0))
          emit("tool-end", "tool complete", part.tool_use_id)
        }
      }
      if (msg.type === "result") {
        const detail = msg.result || msg.errors?.join("\n") || ""
        const status = msg.api_error_status
        const failed = msg.is_error || msg.subtype !== "success" || status === 429 || status === 529
        const limit = error === "rate_limit" || status === 429 && (!error || error === "unknown")
        const op = interrupted ? "interrupted" : !failed ? "final" : limit ? "limit" : "failed"
        emit(op, detail || error || "", "", op === "limit" ? String(Number.isSafeInteger(reset) ? reset : 0) : error || "")
        error = reset = undefined
        active = interrupted = false
      }
    }
    if (!closing) emit("gone", "Claude stream ended")
  } catch (error) {
    if (!closing) emit("gone", String(error))
  }
}

function launchArgs(flags) {
  const extraArgs = {}, additionalDirectories = [], plugins = []
  for (let i = 0; i < flags.length; i++) {
    const [name, ...inline] = flags[i].replace(/^--/, "").split("=")
    const value = inline.length ? inline.join("=") : flags[i + 1] && !flags[i + 1].startsWith("-") ? flags[++i] : null
    if (name === "add-dir") additionalDirectories.push(value)
    else if (name === "plugin-dir") plugins.push({ type: "local", path: value })
    else extraArgs[name] = value
  }
  return { extraArgs, additionalDirectories, plugins }
}

async function start({ agent: a, instructions }) {
  const { query } = await import(process.env.REGENT_CLAUDE_SDK || "@anthropic-ai/claude-agent-sdk")
  const path = process.env.PATH.split(":").map(dir => join(dir, "claude")).find(file => existsSync(file))
  if (!path) throw new Error("claude is missing from PATH")
  const env = { CLAUDE_CODE_ARTIFACT: "1", ...process.env }
  if (a.effort) delete env.CLAUDE_CODE_EFFORT_LEVEL
  effortPinned = !!env.CLAUDE_CODE_EFFORT_LEVEL
  const q = query({ prompt: input(), options: {
    cwd: a.dir, pathToClaudeCodeExecutable: path, includePartialMessages: true,
    ...(a.born ? { resume: a.session } : { sessionId: a.session }),
    ...(a.model && { model: a.model }), ...(a.effort && { effort: a.effort }),
    ...launchArgs(a.args), permissionMode: a.permission === "manual" ? "default" : a.permission,
    allowDangerouslySkipPermissions: a.permission === "bypassPermissions",
    systemPrompt: { type: "preset", preset: "claude_code", append: instructions },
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
      Stop: [{ hooks: [async input => { emit("holds", "", "", JSON.stringify(input.background_tasks || [])); return {} }] }],
    },
    mcpServersDelivery: "initialize",
    mcpServers: { regent: { command: cli, args: ["_tools"],
      env: { REGENT_HOME: home, REGENT_THREAD_ID: actor, REGENT_RUN: run } } },
    allowedTools: ["mcp__regent__*"],
    onElicitation: async () => ({ action: "cancel" }),
    onUserDialog: async () => ({ behavior: "cancelled" }),
    spawnClaudeCodeProcess({ command, args, env, cwd, signal }) {
      const child = spawn("/bin/sh", ["-c", '"$0" _begin $$ && exec "$@"', cli, command, ...args],
        { cwd: cwd || a.dir, env: { ...env, REGENT_HOME: home, REGENT_THREAD_ID: actor, REGENT_RUN: run }, signal, stdio: "pipe" })
      // Claude flushes the last transcript entries on exit. Handing back
      // the session before close makes that write look like another client.
      childClosed = new Promise(resolve => child.once("close", resolve))
      child.stderr.on("data", data => process.stderr.write(data))
      return child
    },
  }})
  void observe(q)
  return q
}

const config = await call("_hello")
let q
try {
  q = await start(config)
  let idle = 0
  for (;;) {
    const event = events[0]
    if (event?.op === "gone") { q.close(); await childClosed }
    const action = await call("_pulse", JSON.stringify({ ack, ...event }))
    if (event) events.shift()
    if (event?.op === "gone" || action.op === "closed") break
    if (action.seq > ack) {
      idle = 0
      switch (action.op) {
        case "prompt": case "steer":
          active = true
          pending.push({ type: "user", session_id: config.agent.session, uuid: action.data, priority: action.op === "steer" ? "next" : "later",
            message: { role: "user", content: action.text }, parent_tool_use_id: null })
          wake?.()
          break
        case "allow": case "session": case "deny":
          decisions.get(action.id)?.(action)
          break
        case "settings": {
          const settings = JSON.parse(action.data)
          try {
            if (settings.model_changed) await q.setModel(settings.model)
            if (settings.permission_changed) await q.setPermissionMode(settings.permission === "manual" ? "default" : settings.permission)
            if (settings.effort_changed) {
              if (effortPinned) throw new Error("CLAUDE_CODE_EFFORT_LEVEL takes effect at launch")
              await q.applyFlagSettings({ effortLevel: settings.effort })
            }
          } catch (error) {
            emit("deferred", String(error))
          }
          break
        }
        case "interrupt":
          if (active) { interrupted = true; await q.interrupt() }
          else emit("interrupted")
          break
        case "close":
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
  for (const event of events) await call("_pulse", JSON.stringify({ ack, ...event })).catch(() => {})
} finally {
  closing = true
  wake?.()
  q?.close()
}
