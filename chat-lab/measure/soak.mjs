import * as NodeFS from "node:fs";
import * as NodeAssert from "node:assert/strict";
import { term, feed, screen } from "./replay.mjs";

const t = term(42, 22);
const checkpoints = [];
let key,
  reopens = 0,
  edits = 0,
  follow = 0;
const check = (ok, msg) => {
  if (!ok)
    throw new Error("Turn " + (checkpoints.length + 1) + " " + msg + "\n" + screen(t).join("\n"));
};
for (const line of NodeFS.readFileSync(process.argv[2], "utf8").trim().split("\n")) {
  for (const m of JSON.parse(line)) {
    if (m.event) {
      const page = screen(t);
      const body = page.join("\n");
      if (key === "compose") {
        const num = String(checkpoints.length + 1).padStart(3, "0");
        check(
          body.includes("› Review " + num + ".") && page.at(-2).includes("東京 café"),
          "missing draft",
        );
      }
      if (key === "type" && m.event === "history") {
        check(page.at(-2).includes("› next"), "missed typing");
        edits++;
      }
      if (key === "resize" && m.event === "latest") {
        check(
          page.at(-2).includes("› next") && page.at(-3).includes("lines"),
          "lost position or editor",
        );
        follow++;
      }
      if (key === "return") {
        check(page.at(-2).includes("› next") && page[0].includes("atlas"), "reopen");
        reopens++;
      }
      if (m.event === "checkpoint") {
        check(page.at(-2).includes("Write a message"), "editor clear");
        check(body.includes("Fixture reply " + m.turn), "missing latest final");
        check(!body.includes("Disconnected"), "disconnected");
        checkpoints.push(m);
      }
      if (m.event === "exit") {
        NodeAssert.equal(m.status, 0);
        console.log(JSON.stringify({ checkpoints, edits, follow, reopens, exit: m }, null, 2));
      }
      key = m.event;
    }
    feed(t, m);
  }
}
NodeAssert.ok(checkpoints.length);
t.dispose();
