// Run by `claude plugin test plugins/regent`. Each hook registered here stands
// for the engine below the band: its environment, the list it watches and the
// attach that a click runs.
import type { On } from "claude-code"
import { expect, mock, test, type TestBody } from "claude-code/testing"

const NOW = Date.parse("2026-12-03T12:00:00Z")
const ENV = { REGENT_THREAD_ID: "lead", REGENT_CLI: "/regent", REGENT_ATTACHED: "1" }
const SESSION = { CLAUDE_CODE_SESSION_ID: "session-1" }
const BAND = {
  plugin: "regent", surface: "terminal", component: "AbovePrompt",
  props: {
    hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 60,
    scroll: { offset: 0, bodyRows: 19 }, view: {}
  }
} as const
const START = { cwd: "/", surface: "terminal", isInteractive: true } as const

const row = (name: string, fields: Record<string, unknown> = {}) => ({
  id: "id-" + name, name, depth: 1, harness: "claude", turn_state: "idle",
  attention: 0, mode: "headless", started: 0, first_line: "", ...fields
})
const review = {
  turn_state: "working", attention: 2, started: NOW - 300_000,
  first_line: "Review the parser change for edge cases"
}

/** Each run prints its lines and exits, except the last, which stays open. */
function engine(on: On, runs: string[][], attach = { exitCode: 0, stdout: "", stderr: "" }) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, ENV)
  const spawned: { argv: readonly string[], env: unknown }[] = []
  const ran: { argv: readonly string[], env: unknown }[] = []
  const toasts: (string | undefined)[] = []
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("process.hookEnv", () => ({ value: SESSION }))
  on("ui.log", () => ({ value: undefined }))
  on("ui.toast", (_, e) => { toasts.push(e.text); return { value: undefined } })
  on("process.spawn", async function* (_, e) {
    spawned.push({ argv: e.argv, env: e.env })
    const run = spawned.length - 1
    for (const text of runs[run] ?? []) yield { stream: "stdout", text }
    if (run < runs.length - 1) return { value: { code: 1, signal: null } }
    await clock.sleep(3_600_000)
    return { value: { code: 0, signal: null } }
  })
  on("process.run", (_, e) => {
    ran.push({ argv: e.argv, env: e.init?.env })
    return { value: { ...attach, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return { clock, spawned, ran, toasts }
}
const list = (...rows: unknown[]) => JSON.stringify(rows) + "\n"

type Kit = Parameters<TestBody>[0]
async function texts($: Kit, bodyColumns = 60) {
  const ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns } })
  const found = (await ui.findAll({ type: "Button" })).map(b => b.text)
  await ui.unmount()
  return found
}

test("draws the descendants as a tree and attaches a pressed one as this agent", async ($, on) => {
  const { clock, spawned, ran } = engine(on, [[list(row("reviewer", review), row("tester", { depth: 2, harness: "codex" }))]])
  await $.session.start(START)
  await clock.settle()
  expect(spawned).toEqual([{ argv: ["/regent", "list", "--watch", "--json", "--descendants-of", "lead"], env: SESSION }])
  expect(await texts($)).toEqual([
    "reviewer claude working Review the parser change for… 5m !2",
    "  tester codex idle"
  ])
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: "id-tester" })
  expect(ran).toEqual([{ argv: ["/regent", "attach", "id-tester", "--focus"], env: SESSION }])
  await ui.unmount()
})

test("indents from this Thread's children, however deep it sits itself", async ($, on) => {
  const { clock } = engine(on, [[list(row("near", { depth: 4 }), row("far", { depth: 5 }))]])
  await $.session.start(START)
  await clock.settle()
  expect(await texts($)).toEqual(["near claude idle", "  far claude idle"])
})

test("shows six rows at most, the last one counting the rest", async ($, on) => {
  const { clock } = engine(on, [[list(..."abcdefgh".split("").map(n => row(n)))]])
  await $.session.start(START)
  await clock.settle()
  expect(await texts($)).toEqual(["a", "b", "c", "d", "e"].map(n => n + " claude idle"))
  const ui = await $.ui.mount(BAND)
  expect((await ui.find({ type: "Text", text: /more/ }))?.text).toBe("+3 more")
  await ui.unmount()
})

test("follows the list: split and unreadable lines do no harm, an empty one draws nothing", async ($, on) => {
  const whole = list(row("reviewer"))
  const { clock, spawned } = engine(on, [["regent is starting\n", whole.slice(0, 9), whole.slice(9)]])
  await $.session.start(START)
  await clock.settle()
  expect(await texts($)).toEqual(["reviewer claude idle"])
  expect(spawned).toHaveLength(1)
})

test("draws nothing once the last child has gone", async ($, on) => {
  const { clock } = engine(on, [[list(row("reviewer")), list()]])
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: "Box" })).toBeUndefined()
  await ui.unmount()
})

test("watches again after the list ends, drawing nothing until it prints", async ($, on) => {
  const { clock, spawned } = engine(on, [[list(row("reviewer"))], [list(row("tester"))]])
  await $.session.start(START)
  await clock.settle()
  expect(await texts($)).toEqual([])
  await clock.advance(1000)
  expect(spawned).toHaveLength(2)
  expect(await texts($)).toEqual(["tester claude idle"])
})

test("marks each child by its attach", async ($, on) => {
  const { clock } = engine(on, [[list(
    row("one", { mode: "attached" }), row("two", { mode: "attaching", turn_state: "working" }),
    row("three", { mode: "closing" }), row("four"))]])
  await $.session.start(START)
  await clock.settle()
  expect(await texts($)).toEqual([
    "● one claude idle attached", "two claude working attaching", "three claude idle closing", "four claude idle"
  ])
  const ui = await $.ui.mount(BAND)
  expect((await ui.find({ type: "Text", text: "● " }))?.props).toMatchObject({ color: "green" })
  expect((await ui.find({ type: "Text", text: " attached" }))?.props).toMatchObject({ dimColor: false })
  expect((await ui.find({ type: "Text", text: " attaching" }))?.props).toMatchObject({ dimColor: true })
  await ui.unmount()
})

test("keeps a row inside the band: the task is cut first, then the attach's word", async ($, on) => {
  const { clock } = engine(on, [[list(row("reviewer", { ...review, mode: "attached" }))]])
  await $.session.start(START)
  await clock.settle()
  expect(await texts($, 60)).toEqual(["● reviewer claude working attached Review the parser… 5m !2"])
  expect(await texts($, 40)).toEqual(["● reviewer claude working attached 5m !2"])
  expect(await texts($, 36)).toEqual(["● reviewer claude working Rev… 5m !2"])
})

test("says why an attach failed", async ($, on) => {
  const { clock, toasts } = engine(on, [[list(row("reviewer"))]], { exitCode: 1, stdout: "", stderr: "reviewer is archived\n" })
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: "id-reviewer" })
  expect(toasts).toEqual(["reviewer is archived"])
  await ui.unmount()
})

test("does not attach a child that is already opening", async ($, on) => {
  const { clock, ran, toasts } = engine(on, [[list(row("reviewer", { mode: "attaching" }))]])
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: "id-reviewer" })
  expect(ran).toEqual([])
  expect(toasts).toEqual(["reviewer is opening"])
  await ui.unmount()
})

const quiet = (env: Record<string, string>): TestBody => async ($, on) => {
  mock.clock(on, { now: NOW })
  mock.env(on, env)
  let spawned = 0
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("process.spawn", async function* () {
    spawned++
    yield* []
    return { value: { code: 0, signal: null } }
  })
  await $.session.start(START)
  expect(await texts($)).toEqual([])
  expect(spawned).toBe(0)
}
test("stays out of a session Regent did not start", quiet({}))
test("stays out of a headless session", quiet({ ...ENV, REGENT_ATTACHED: "" }))
