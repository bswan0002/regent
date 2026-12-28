// SDK test double. Uses the same host and socket as the real SDK, including its
// asynchronous input stream, interrupts, and canUseTool callback.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"

export function query({ prompt, options }) {
  const session = options.resume || options.sessionId
  const { REGENT_HOME: home, REGENT_AGENT: name } = process.env
  const seen = home + "/fake-" + session
  if (!!options.resume !== existsSync(seen)) throw new Error("wrong session")
  const queue = []
  let pending, running, closed, steering
  const emit = message => { queue.push(message); pending?.() }
  const finish = (result, is_error = false) => emit({ type: "result", subtype: is_error ? "error" : "success", result, is_error })
  const log = text => appendFileSync(home + "/prompts-" + name, text + "\n----\n")
  // Whether the host has stored this tool call. A real call is on record well before it runs.
  const recorded = async id => {
    for (let n = 0; n < 100; n++) {
      const rows = await new Promise(resolve => execFile(process.env.REGENT_CLI, ["history", name, "--limit", "100", "--json"],
        (error, stdout) => resolve(error ? [] : JSON.parse(stdout).rows)))
      if (rows.some(row => row.event === "tool" && row.source === id)) return true
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  void (async () => {
    turns: for await (const msg of prompt) {
      const text = msg.message.content
      log(text)
      appendFileSync(home + "/turns-" + name, process.pid + "\n")
      writeFileSync(seen, "")
      emit({ type: "system", subtype: "init", session_id: session })
      if (text.includes("compact fixture")) {
        writeFileSync(home + "/compacting", "")
        while (!closed && !existsSync(home + "/changed")) await new Promise(resolve => setTimeout(resolve, 30))
        if (closed) break
        const hook = options.hooks.SessionStart[0].hooks[0]
        const output = await hook({ source: "compact" })
        finish(output.hookSpecificOutput.additionalContext)
        continue
      }
      if (text.includes("background reviewer")) {
        const review = { agent_id: "review-1" }
        const task = { task_type: "local_agent" }
        const hook = (name, input) => options.hooks[name][0].hooks[0](input)
        await hook("SubagentStart", review)
        await hook("SubagentStart", review)
        await hook("SubagentStop", { agent_id: "unknown" })
        await hook("Stop", { background_tasks: [task] })
        emit({ type: "system", subtype: "background_tasks_changed", tasks: [task] })
        finish("started review")
        while (!closed && !existsSync(home + "/reviewed")) await new Promise(resolve => setTimeout(resolve, 30))
        if (closed) break
        await hook("SubagentStop", review)
        emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_type: "watcher", ambient: true }] })
        emit({ type: "system", subtype: "init", session_id: session })
        await hook("Stop", { background_tasks: [{ kind: "Monitor" }, { type: "local_bash" }] })
        finish("review complete")
        continue
      }
      if (text.includes("account fixture") && !existsSync(seen + "-limit")) {
        writeFileSync(seen + "-limit", "")
        const seconds = Math.ceil(Date.now() / 1000) + Number(text.match(/reported for (\d+)s/)?.[1] ?? 3)
        if (text.includes("reported")) emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: seconds } })
        const error = text.includes("billing") ? "billing_error" : "rate_limit"
        emit({ type: "assistant", error, message: { content: [] } })
        emit({ type: "result", subtype: "success", api_error_status: 429, result: error, is_error: true })
        continue
      }
      if (text.includes("Write a brief for its next session")) {
        writeFileSync(home + "/briefing", "")
        while (existsSync(home + "/wait-brief")) await new Promise(resolve => setTimeout(resolve, 50))
        if (existsSync(home + "/fail-brief")) finish("brief failed", true)
        else finish("Carry the handoff text.")
        continue
      }
      if (text.includes("host crash")) {
        await new Promise(resolve => setTimeout(resolve, 250))
        process.exit(8)
      }
      if (steering) { steering = false; finish("steered " + text); continue }
      if (text.includes("await steer")) { steering = true; emit({ type: "assistant", message: { content: [{ type: "text", text: "listening" }] } }); continue }
      if (text.includes("need approval")) {
        if (text.includes("test tool boundary")) emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", id: "tool-1", input: { command: "pwd" } }] } })
        const call = text.match(/^call: (.*)$/m)
        const result = await options.canUseTool("Bash", call ? JSON.parse(call[1]) : { command: "pwd" }, { toolUseID: "tool-1" })
        finish(result.behavior + " " + (result.message || ""))
        continue
      }
      // Plays the steps in `calls`: text, and tools that succeed, fail or stay open. `finish-calls` ends it.
      if (text.includes("scripted fixture")) {
        for (const step of JSON.parse(readFileSync(home + "/calls", "utf8"))) {
          const id = "call-" + randomUUID()
          const part = step.tool ? { type: "tool_use", name: step.tool, id, input: step.input || {} } : { type: "text", text: step.text }
          emit({ type: "assistant", message: { content: [part] } })
          if (step.sh && !await recorded(id)) { finish(id + " never came on record", true); continue turns }
          if (step.sh) await new Promise(resolve => spawn("/bin/sh", ["-c", step.sh], { env: { ...process.env, CLAUDE_CODE_SESSION_ID: session }, stdio: "ignore" }).on("exit", resolve))
          if (step.tool && !step.open) emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !!step.error }] } })
        }
        while (!closed && !existsSync(home + "/finish-calls")) await new Promise(resolve => setTimeout(resolve, 30))
        if (closed) break
        finish("calls finished")
        continue
      }
      if (text.includes("sh: die")) { finish("model refused", true); continue }
      const code = text.split("\n").filter(line => line.startsWith("sh: ")).map(line => line.slice(4)).join("\n")
      if (!code) { finish("heard: " + text.replaceAll("\n", " ")); continue }
      const tool = text.includes("test tool boundary")
      if (tool) emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", id: "call", input: { command: "fixture command" } }] } })
      const child = spawn("/bin/sh", ["-c", code], { env: { ...process.env, CLAUDE_CODE_SESSION_ID: session }, stdio: ["ignore", "pipe", "pipe"] })
      running = child
      let answer = ""
      for (const s of [child.stdout, child.stderr]) s.on("data", data => { answer += data })
      child.on("exit", () => {
        if (running !== child) return
        if (tool) emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call" }] } })
        running = undefined
        if (!tool) finish(answer.trim())
      })
    }
  })()
  return {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (!queue.length) await new Promise(resolve => { pending = resolve })
        pending = undefined
        while (queue.length) yield queue.shift()
      }
    },
    interrupt() { running?.kill(); running = undefined; steering = false; finish("interrupted", true) },
    setModel() {}, setPermissionMode() {}, applyFlagSettings() {},
    close() { closed = true; running?.kill(); pending?.() },
  }
}
