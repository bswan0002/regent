// Fails on a link or anchor in the built site that leads nowhere. VitePress checks only pages.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

const dist = resolve(import.meta.dirname, "../.vitepress/dist");
const pages = new Map();
for (const file of readdirSync(dist, { recursive: true })) {
  if (!file.endsWith(".html")) continue;
  const html = readFileSync(join(dist, file), "utf8");
  pages.set(`/${file}`, {
    ids: new Set([...html.matchAll(/\sid="([^"]*)"/g)].map((m) => decode(m[1]))),
    links: [...html.matchAll(/\s(?:href|src)="([^"]*)"/g)].map((m) => decode(m[1])),
  });
}

function decode(text) {
  return text.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'");
}

const problems = new Set();
for (const [from, { links }] of pages) {
  for (const link of links) {
    if (/^(\w+:|\/\/)/.test(link)) continue;
    const [path, anchor] = link.split("#");
    let to = path === "" ? from : posix.resolve(posix.dirname(from), decodeURI(path));
    if (path.endsWith("/")) to = posix.join(to, "index.html");
    else if (pages.has(`${to}.html`)) to += ".html";
    if (!pages.has(to) && !existsSync(join(dist, to))) problems.add(`${from}: ${link} leads nowhere`);
    else if (anchor && !pages.get(to)?.ids.has(decodeURIComponent(anchor)))
      problems.add(`${from}: ${link} has no such anchor`);
  }
}
if (pages.size === 0) problems.add("the site has no pages");
console.log([...problems].join("\n") || `Every link in ${pages.size} pages leads somewhere.`);
process.exitCode = problems.size ? 1 : 0;
