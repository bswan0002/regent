import headless from "@xterm/headless";
import unicode from "@xterm/addon-unicode11";
import * as NodeFS from "node:fs";

export function term(w, h) {
  const t = new headless.Terminal({
    cols: w,
    rows: h,
    scrollback: 0,
    allowProposedApi: true,
    logLevel: "off",
  });
  t.loadAddon(new unicode.Unicode11Addon());
  t.unicode.activeVersion = "11";
  return t;
}

export const screen = (t) =>
  Array.from(
    { length: t.rows },
    (_, i) => t.buffer.active.getLine(i)?.translateToString(true, 0, t.cols).trimEnd() ?? "",
  );
export const feed = (t, msg) => {
  if (msg.bytes) t._core.writeSync(new Uint8Array(Buffer.from(msg.bytes, "base64")));
  else if (msg.size) t.resize(...msg.size);
};

function analyze(run) {
  const t = term(48, 22);
  let matched = false,
    action,
    check,
    back = 0,
    chars = "",
    bytes = 0;
  const metrics = {},
    failures = [];
  const add = (name, v) => (metrics[name] ??= []).push(v);
  for (const msg of run.events) {
    if (msg.event) {
      if (action && check && !matched) failures.push(action.event);
      if (process.env.SHOW && check) console.error(action.event, screen(t).join("\n"));
      matched = false;
      action = msg;
      check = undefined;
      switch (msg.event) {
        case "start":
          check = (s) => s[0].includes("Fleet") && s[2].includes("compiler-1");
          break;
        case "inbox":
          check = (s) => s[0].includes("Inbox") && s[2].includes("Publish");
          break;
        case "select":
          check = (s) => s[3].includes("▌") && s[3].includes("live-preview");
          break;
        case "open":
        case "reopen":
          check = (s) =>
            s[0].includes("Chat") &&
            s[0].includes("live-preview") &&
            s.some((l) => l.includes("Sample #" + (run.rows - 1))) &&
            s.some((l) => l.includes("▏"));
          break;
        case "type":
          chars += "abcdxyz"[chars.length];
          check = (s) => s.some((l) => l.includes(chars + "▏"));
          break;
        case "paste":
          check = (s) =>
            s.some((l) => l.includes("東京")) && s.some((l) => l.includes("xyz apple"));
          break;
        case "scroll":
          back += (metrics.scroll?.length ?? 0) < 2 ? 4 : -4;
          check = (s) =>
            s.some((l) => l.includes(back ? "Reading  " + back + " earlier" : "Live")) &&
            s.some((l) => l.includes("Sample #" + (run.rows - 1 - back)));
          break;
        case "resize":
          check = (s) =>
            s[0].includes(msg.size[0] + "c") &&
            s.at(-1).includes("Esc back") &&
            s.some((l) => l.includes("東京"));
          break;
        case "send":
          check = (s) =>
            s.some((l) => l.includes("You    abcdxyz")) &&
            s.some((l) => l.includes(run.rows + 1 + " records"));
          break;
        case "back":
          check = (s) => s[0].includes("Inbox") && s[3].includes("▌");
          break;
        case "fleet":
          check = (s) => s[0].includes("Fleet");
          break;
        case "exit":
          add("cpu", msg.cpu);
          add("MiB", msg.MiB);
          add("KiB", bytes / 1024);
          break;
      }
    }
    feed(t, msg);
    if (msg.bytes) bytes += Buffer.byteLength(msg.bytes, "base64");
    if (msg.bytes && check && !matched && check(screen(t))) {
      matched = true;
      add(action.event, msg.at - action.at);
    }
  }
  t.dispose();
  return { metrics, failures };
}

if (process.argv[1]?.endsWith("/replay.mjs")) {
  const runs = NodeFS.readFileSync(process.argv[2], "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  const result = {};
  for (const run of runs) {
    const { metrics, failures } = analyze(run);
    const group = (result[run.name + " / " + run.rows] ??= {});
    if (failures.length) {
      process.exitCode = 1;
      console.error(run.name, run.round, "missing", failures.join(", "));
    }
    for (const [key, values] of Object.entries(metrics)) (group[key] ??= []).push(...values);
  }
  if (process.argv.includes("--json"))
    console.log(JSON.stringify(result, (_, v) => (typeof v === "number" ? +v.toFixed(3) : v), 2));
  else
    for (const [name, group] of Object.entries(result)) {
      console.log(name);
      for (const [key, values] of Object.entries(group)) {
        values.sort((a, b) => a - b);
        const qs = [0.5, 0.95, 1].map((p) => values[Math.ceil(p * values.length) - 1].toFixed(2));
        console.log(key, values.length, ...qs);
      }
    }
}
