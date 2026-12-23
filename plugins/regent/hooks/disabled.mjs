// Installed plugins load in unrelated Claude sessions too. Answer the MCP
// handshake with no tools, without opening a database or contacting Regent.
import { createInterface } from "node:readline"

const parent = process.ppid
setInterval(() => {
  if (process.ppid !== parent || parent === 1) process.exit()
}, 1000).unref()

for await (const line of createInterface({ input: process.stdin })) {
  let message
  try { message = JSON.parse(line) } catch { continue }
  if (message?.id == null) continue
  const response = { jsonrpc: "2.0", id: message.id }
  switch (message.method) {
    case "initialize":
      response.result = {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "regent", version: "0" }
      }
      break
    case "tools/list": response.result = { tools: [] }; break
    case "ping": response.result = {}; break
    default: response.error = { code: -32601, message: "No Regent Thread attached" }
  }
  console.log(JSON.stringify(response))
}
