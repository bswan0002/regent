// List the skills Claude Code has in a folder. Only a session's `init` says which commands are
// skills, and it comes with the first prompt, so send a built-in command that runs no turn.
// Reads { dir, args, timeout } on stdin and writes [{ target, description }].
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { PassThrough } from "node:stream"
import { findClaude, launchArgs } from "./claude-launch.mjs"

const LOCAL = "reload-skills"
const parent = process.ppid
const { dir, args, timeout } = JSON.parse(readFileSync(0, "utf8"))
const sdk = process.env.REGENT_CLAUDE_SDK || "@anthropic-ai/claude-agent-sdk"
// Node version managers may have prepended their own bin directory.
const path = process.env.REGENT_LAUNCH_PATH || process.env.PATH || ""
// This session is nobody's Thread.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("REGENT_")))
env.PATH = path

const prompts = new PassThrough({ objectMode: true })
/** @type {any} */
let query
/** @type {any} */
let child
let exited
let stop, skills
const stopped = new Promise((_, reject) => { stop = text => reject(new Error(text)) })
const timer = setTimeout(() => stop(`no answer in ${timeout / 1000}s`), timeout)
// A killed caller cannot say so, and Claude must not outlive the search.
const orphan = setInterval(() => { if (process.ppid !== parent) stop("the caller is gone") }, 250)

// A plugin's skill can be listed as `plugin:name`, and its command as `name`.
const commandOf = (skill, skills, commands) =>
  commands.find(({ name, aliases }) => name === skill || aliases?.includes(skill)) ??
  commands.find(({ name, builtin }) => !builtin && skill.endsWith(`:${name}`) && !skills.includes(name))

async function list() {
  const claude = findClaude(path)
  if (!claude) throw new Error("claude is missing from PATH")
  const start = (await import(sdk)).query
  const { extraArgs, additionalDirectories, plugins } = launchArgs(args)
  delete extraArgs["mcp-config"] // A role's servers have nothing to add here.
  query = start({ prompt: prompts, options: {
    cwd: dir, env, pathToClaudeCodeExecutable: claude, extraArgs, additionalDirectories, plugins,
    settingSources: ["user", "project", "local"], settings: { disableAllHooks: true },
    strictMcpConfig: true, persistSession: false, stderr: () => {},
    spawnClaudeCodeProcess({ command, args, env, cwd }) {
      child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] })
      exited = new Promise(resolve => { child.once("exit", resolve); child.once("error", resolve) })
      return child
    },
  } })
  const { commands } = await query.initializationResult()
  // Anything else of that name would be a prompt, and start a turn.
  if (!commands.some(({ name, builtin }) => name === LOCAL && builtin === true)) {
    throw new Error(`this Claude Code has no built-in /${LOCAL}. Update Claude Code.`)
  }
  prompts.write({ type: "user", message: { role: "user", content: `/${LOCAL}` }, parent_tool_use_id: null })
  for await (const message of query) {
    if (message.type !== "system" || message.subtype !== "init") continue
    if (!Array.isArray(message.skills)) break
    return message.skills.map(target => ({ target, description: commandOf(target, message.skills, commands)?.description ?? "" }))
  }
  throw new Error("Claude Code sent no skill list")
}

try {
  skills = await Promise.race([list(), stopped])
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  clearTimeout(timer)
  clearInterval(orphan)
  prompts.end()
  query?.close()
  if (child) {
    child.kill()
    const kill = setTimeout(() => child.kill("SIGKILL"), 1000)
    await exited
    clearTimeout(kill)
  }
}
if (skills) await new Promise(resolve => process.stdout.write(JSON.stringify(skills), resolve))
process.exit()
