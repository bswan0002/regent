// A Claude Code mod. Tree ordering, scope, attention and attach all come from
// the same Blood commands as the Fleet. Older clients ignore the modules key.
import type { Register } from "claude-code"

type Thread = {
  id: string, name: string, depth: number, harness: string, turn_state: string,
  attention: number, mode: string, started: number, first_line: string
}
const colors: Record<string, string> = { working: "green", waiting: "cyan", approval: "red", blocked: "yellow" }

function age(ms: number) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return sec + "s"
  if (sec < 3600) return Math.floor(sec / 60) + "m"
  if (sec < 86400) return Math.floor(sec / 3600) + "h"
  return Math.floor(sec / 86400) + "d"
}

function parse(line: string): Thread[] | undefined {
  try {
    const data = JSON.parse(line)
    return Array.isArray(data) ? data : undefined
  } catch { return undefined }
}

export const register: Register = on => {
  let rows: Thread[] = []
  let cli: string | undefined
  on("session.start", async ($, e, next) => {
    const result = await next(e)
    const thread = await $.env.get("REGENT_THREAD_ID")
    const bin = await $.env.get("REGENT_CLI")
    if (cli || !thread || !bin || await $.env.get("REGENT_ATTACHED") !== "1") return result
    cli = bin
    const argv = [bin, "list", "--watch", "--json", "--descendants-of", thread]
    const watch = async () => {
      const env = await $.process.hookEnv()
      let delay = 1000
      for (;;) {
        let left = ""
        try {
          for await (const chunk of $.process.spawn({ argv, env })) {
            if (chunk.stream !== "stdout") continue
            const lines = (left + chunk.text).split("\n")
            left = lines.pop() ?? ""
            for (const line of lines) {
              const data = parse(line)
              if (!data) continue
              rows = data
              delay = 1000
              $.ui.invalidate("ui.render")
            }
          }
        } catch (err) { $.ui.log(String(err), { to: "debug" }) }
        rows = []
        $.ui.invalidate("ui.render")
        await $.clock.sleep(delay)
        delay = Math.min(delay * 2, 60000)
      }
    }
    watch().catch(() => undefined)
    $.clock.every(30000, () => { if (rows.length) $.ui.invalidate("ui.render") })
    return result
  })

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const bin = cli
    if (!bin || !rows.length || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const shown = rows.length > 6 ? rows.slice(0, 5) : rows
    const depth = Math.min(...shown.map(r => r.depth))
    const open = async (r: Thread) => {
      if (r.mode === "attaching") return $.ui.toast(r.name + " is opening")
      const env = await $.process.hookEnv()
      const run = await $.process.run([bin, "attach", r.id, "--focus"], { env })
      if (run.exitCode) $.ui.toast(run.stderr.trim() || "Cannot attach " + r.name)
    }
    return <Box flexDirection="column">
      {shown.map(r => {
        const attached = r.mode === "attached"
        const indent = "  ".repeat(r.depth - depth)
        const dot = attached ? "● " : ""
        const mode = r.mode === "headless" ? "" : " " + r.mode
        const ageText = r.started ? " " + age(now - r.started) : ""
        const count = r.attention ? " !" + r.attention : ""
        const used = indent.length + dot.length + r.name.length + r.harness.length + r.turn_state.length + ageText.length + count.length + 2
        const suffix = used + mode.length <= e.props.bodyColumns ? mode : ""
        const space = e.props.bodyColumns - used - suffix.length - 1
        const task = space < 2 ? "" : r.first_line.length <= space ? r.first_line : r.first_line.slice(0, space - 1).trimEnd() + "…"
        return <Button key={r.id} plain onPress={() => open(r)}>
          {indent}<Text color="green">{dot}</Text>{r.name} <Text dimColor>{r.harness}</Text>{" "}
          <Text color={colors[r.turn_state] ?? "gray"}>{r.turn_state}</Text>
          <Text dimColor={!attached}>{suffix}</Text>
          <Text dimColor>{task && " " + task}{ageText}</Text>
          <Text color="yellow">{count}</Text>
        </Button>
      })}
      {shown.length < rows.length ? <Text dimColor>+{rows.length - shown.length} more</Text> : null}
    </Box>
  })
}
