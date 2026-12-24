// How Claude's helpers read a role's arguments and find the installed CLI.
import { accessSync, constants } from "node:fs"
import { join } from "node:path"

export function launchArgs(flags) {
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

export function findClaude(path) {
  return path.split(":").filter(Boolean).map(dir => join(dir, "claude")).find(file => {
    try { accessSync(file, constants.X_OK); return true } catch { return false }
  })
}
