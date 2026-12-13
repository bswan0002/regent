// Reconstruct terminal state and examine only the explicit synthetic clipboard request.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import { feed, term, screen } from "./replay.mjs";
const { events } = JSON.parse(NodeFS.readFileSync(process.argv[2], "utf8"));
const t = term(36, 20);
const frames = {};
let name;
let bytes = "";
for (const event of events) {
  if (event.event) {
    if (name) frames[name] = screen(t);
    name = event.event;
  }
  if (event.bytes) bytes += Buffer.from(event.bytes, "base64").toString("latin1");
  feed(t, event);
}
t.dispose();
NodeAssert.equal(events.at(-1).status, 0);
const clipboard = [...bytes.matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]+)\x07/g)].map((m) =>
  Buffer.from(m[1], "base64").toString(),
);
NodeAssert.deepEqual(clipboard, [
  'const key = label.normalize("NFKC");\nreturn index.find(key);\n',
]);
const has = (frame, ...strings) => {
  for (const str of strings)
    NodeAssert.ok(
      frames[frame].some((line) => line.includes(str)),
      frame + " lacks " + str,
    );
};
has("selection", "^G copy");
has("before", "Station", "東京", "lines");
has("keys", "Chat keys", "Send or confirm", "New line");
has("keysEnd", "Close keys");
NodeAssert.deepEqual(frames.after, frames.before);
has("review", "y once", "Y session", "d deny", "PgUp review");
has("choose", "Allow session?", "n cancel");
has("cancel", "d deny");
has("earlier", "Save the station list", "~/orchard");
has("once", "Allow once?");
has("closed", "no longer open", "Tab switch");
NodeAssert.doesNotMatch(frames.closed.join(" "), /Allow once|y once|d deny/);
has("refuse", "Cannot send here");
has("question", "Answer question", "^O keys");
has("restore", "Closest first.");
has("answered", "You  Answer", "Message draft", "Unsent words");
console.log(
  JSON.stringify(
    {
      frames: Object.keys(frames).length,
      clipboard,
      review: frames.review,
      closed: frames.closed,
      help: frames.keys,
      draft: frames.answered.slice(-3),
    },
    null,
    2,
  ),
);
