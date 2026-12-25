// Writes the site's CLI reference, reference/cli/, from docs/commands.md: one page for each command,
// an index with what they share, and the sidebar. `tests/docs.py` keeps commands.md in step with the
// CLI's own help, so nobody edits or commits these pages.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const SOURCE = new URL("../../commands.md", import.meta.url);
const OUT = new URL("../reference/cli/", import.meta.url);
const NOTE = "<!-- Written by scripts/cli-reference.mjs from docs/commands.md. Edit that file. -->\n\n";

// Splits text at its headings of one level: [text before the first, [heading, body], ...].
function split(text, level) {
  const mark = `${"#".repeat(level)} `;
  const parts = [["", ""]];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && line.startsWith(mark)) parts.push([line.slice(mark.length), ""]);
    else parts.at(-1)[1] += `${line}\n`;
  }
  return [parts[0][1], ...parts.slice(1)];
}

const [, ...groups] = split(readFileSync(SOURCE, "utf8"), 2);
const conventions = groups.find(([name]) => name === "Conventions")[1];
const setup = groups.filter(([name]) => name !== "Conventions");

function link(target) {
  if (/^\w+:/.test(target)) return target;
  const [path, anchor = ""] = target.split("#");
  if (path === "" && anchor.startsWith("regent-")) return `./${anchor.slice("regent-".length)}.md`;
  if (path === "") return `./index.md#${anchor}`;
  const page = { "glossary.md": "../glossary.md", "configuration.md": "../config.md" }[path];
  if (!page) throw new Error(`docs/commands.md links to ${target}, which the site does not have`);
  return anchor ? `${page}#${anchor}` : page;
}

// Links go to the site's pages, and an indented block becomes a fenced one.
const page = (text) =>
  text
    .replace(/\]\(([^)\s]+)\)/g, (_, target) => `](${link(target)})`)
    .replace(/(?:^ {4}.*\n)+/gm, (block) => `\`\`\`sh\n${block.replace(/^ {4}/gm, "")}\`\`\`\n`)
    .trim();

// A command's first paragraph after its usage, as the index's one line about it.
const summary = (body) => page(body).split("\n\n").find((part) => !part.startsWith("```")).split("\n")[0];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const write = (file, text) => writeFileSync(new URL(file, OUT), text);

// A title becomes a file name, so only a new `regent <word>` is one.
function command(title) {
  const name = /^regent ([a-z]+)$/.exec(title)?.[1];
  if (!name || name === "index") throw new Error(`docs/commands.md: "${title}" does not name a command`);
  if (sidebar.some(({ text }) => text === name)) throw new Error(`docs/commands.md has "${title}" twice`);
  return name;
}

const sidebar = [];
let index = "";
for (const [group, body] of setup) {
  const [intro, ...commands] = split(body, 3);
  index += `\n### ${group}\n\n${intro.trim() ? `${page(intro)}\n\n` : ""}`;
  for (const [title, text] of commands) {
    const name = command(title);
    write(`${name}.md`, `${NOTE}# ${title}\n\n${page(text)}\n\nEvery command also takes the [global options](./index.md#global-options).\n`);
    index += `- [\`${title}\`](./${name}.md): ${summary(text)}\n`;
    sidebar.push({ text: name, link: `/reference/cli/${name}` });
  }
}
write(
  "index.md",
  `${NOTE}# CLI\n\nEvery \`regent\` command. Run \`regent <command> --help\` for a short form in your terminal.\n\n## Commands\n${index}\n## Conventions\n\n${page(conventions)}\n`,
);
write("sidebar.json", `${JSON.stringify(sidebar, null, 2)}\n`);
console.log(`Wrote the reference for ${sidebar.length} commands.`);
