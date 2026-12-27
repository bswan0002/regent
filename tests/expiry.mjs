// An SDK test double whose tool calls wait for approval. "alone" ends its mail's turn first,
// and asks from a turn that it starts itself, as Claude does when a subagent hands back.
import { appendFileSync, existsSync } from "node:fs"

export function query({ prompt, options }) {
  const session = options.resume || options.sessionId
  const out = []
  let wake, closed
  const emit = message => { out.push(message); wake?.() }
  const init = () => emit({ type: "system", subtype: "init", session_id: session })
  const finish = result => emit({ type: "result", subtype: "success", result })
  const ask = () => options.canUseTool("Bash", { command: "pwd" }, { toolUseID: "tool" })
  void (async () => {
    for await (const { message, uuid } of prompt) {
      const text = message.content
      appendFileSync(process.env.REGENT_HOME + "/prompts", JSON.stringify(text) + "\n")
      emit({ type: "command_lifecycle", command_uuid: uuid, state: "started" })
      init()
      if (text.includes("alone")) {
        await options.hooks.Stop[0].hooks[0]({ background_tasks: [{ type: "local_agent" }] })
        finish("started")
        // The host reads that end before it hears of the next turn's call.
        await new Promise(resolve => setTimeout(resolve, 300))
        init()
        const answer = await ask()
        await options.hooks.Stop[0].hooks[0]({ background_tasks: [] })
        finish("alone " + answer.behavior)
      } else if (/need approval|turn was cut off/.test(text)) finish((await ask()).behavior)
      else {
        while (text.includes("slow") && !closed && !existsSync(process.env.REGENT_HOME + "/release")) {
          await new Promise(resolve => setTimeout(resolve, 30))
        }
        finish("heard")
      }
    }
  })()
  return {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (!out.length) await new Promise(resolve => { wake = resolve })
        while (out.length) yield out.shift()
      }
    },
    async interrupt() { finish("interrupted") },
    setModel() {}, setPermissionMode() {}, applyFlagSettings() {},
    close() { closed = true; wake?.() },
  }
}
