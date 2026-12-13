import { feed, term, screen } from "./replay.mjs";
import { capture } from "./capture.mjs";
import * as NodeFS from "node:fs";
const [src, out] = process.argv.slice(2);
if (out) NodeFS.mkdirSync(out, { recursive: true });
const run = JSON.parse(NodeFS.readFileSync(src, "utf8").split("\n")[0]);
const t = term(46, 24);
let prev;
let n = 0;
for (const msg of run.events) {
  if (msg.event) {
    if (prev) {
      const slug = String(n++).padStart(2, "0") + "-" + prev;
      const b = t.buffer.active;
      console.log("--", slug, "(" + b.cursorX + "," + b.cursorY + ")");
      console.log(screen(t).join("\n"));
      if (out) capture(t, out + "/" + slug + ".png");
    }
    prev = msg.event;
  }
  feed(t, msg);
}
t.dispose();
