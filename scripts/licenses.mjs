// What a release carries must come with its license: in the package itself, in Blood's own notices,
// which scripts/npm-package.sh copies, or in a section of THIRD_PARTY_NOTICES.md under its name.
import { existsSync, readdirSync, readFileSync } from "node:fs"

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const sections = new Map(read("THIRD_PARTY_NOTICES.md").split(/^## /m).slice(1).map(section => {
  const end = section.indexOf("\n")
  return [section.slice(0, end).trim(), section.slice(end)]
}))
const covered = name => /licen[cs]e/i.test(sections.get(name) ?? "")
const missing = []

for (const [, name, url] of read("package.lock").matchAll(/^\s*name: "(.*)"\n\s*url: "(.*)"/gm)) {
  if (url !== "https://github.com/anomalyco/blood.git" && !covered(name)) missing.push(`${name} from ${url}`)
}
const blood = `v${read(".blood-version").trim()}`
if (!covered("Blood") || !sections.get("Blood").split(/[\s,]+|\.\s/).includes(blood)) missing.push(`Blood ${blood}`)
for (const [path, entry] of Object.entries(JSON.parse(read("package-lock.json")).packages)) {
  if (!path || entry.dev || entry.optional) continue
  const dir = new URL(`../${path}/`, import.meta.url)
  const own = existsSync(dir) && readdirSync(dir).some(file => /^(licen[cs]e|copying)/i.test(file))
  if (!own && !covered(path.replace(/^.*node_modules\//, ""))) missing.push(`${path}@${entry.version}`)
}
if (missing.length) {
  console.error(`THIRD_PARTY_NOTICES.md has no license for: ${missing.join(", ")}`)
  process.exitCode = 1
}
