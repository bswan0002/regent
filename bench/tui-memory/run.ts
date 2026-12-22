#!/usr/bin/env node
/**
 * #929: does a long-lived `regent tui` grow in memory, or slow down, as it visits Chats with long
 * transcripts? A real `regent tui` in a dedicated Rex session, driven by keys, under the inspector
 * so the run can force a full GC and read the retained heap. Isolated Regent state, a fake pi, and
 * synthetic transcripts (fixture.ts): nothing of the user's is read or written.
 *
 * Usage: node bench/tui-memory/run.ts [--out DIR] [--only empty,populated,scroll] [--visits N]
 *        [--every N] [--turns N] [--threads N] [--recorded N] [--no-hooks] [--quick] [--keep]
 *        [--snapshot] [--passive] [--explore]
 */
import { runnerEnv } from "../runner.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSqlite from "node:sqlite";
import { writeSession } from "./fixture.ts";

const { performance } = NodePerfHooks;
const HERE = import.meta.dirname;
const REPO = NodePath.resolve(HERE, "../..");
const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const QUICK = argv.includes("--quick");
const ONLY = (flag("--only") ?? "empty,populated,scroll").split(",").filter(Boolean);
const VISITS = Number(flag("--visits") ?? (QUICK ? 30 : 300));
const EVERY = Number(flag("--every") ?? (QUICK ? 10 : 25));
const WARM = QUICK ? 3 : 10;
const TURNS = Number(flag("--turns") ?? (QUICK ? 60 : 400));
const THREADS = Number(flag("--threads") ?? (QUICK ? 3 : 6));
const RECORDED = Number(flag("--recorded") ?? (QUICK ? 2 : 10));
const SCROLL_PAGES = 8;
const HOOKS = !argv.includes("--no-hooks");
/** Read memory without forcing a GC, to see where RSS settles on its own. */
const PASSIVE = argv.includes("--passive");
const OUT = NodePath.resolve(
  flag("--out") ?? NodePath.join(HERE, "results", new Date().toISOString().slice(0, 10)),
);

NodeFS.mkdirSync(OUT, { recursive: true });
const BENCH = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgb929-"));
const D = {
  state: NodePath.join(BENCH, "state"),
  config: NodePath.join(BENCH, "config"),
  bin: NodePath.join(BENCH, "bin"),
  proj: NodePath.join(BENCH, "proj"),
  sessions: NodePath.join(BENCH, "sessions"),
  pi: NodePath.join(BENCH, "pi-agent"),
};
for (const d of Object.values(D)) NodeFS.mkdirSync(d, { recursive: true });
NodeFS.mkdirSync(NodePath.join(D.config, "projects"));
const SESSION_LABEL = `bench929-${process.pid}`;

const rawFile = NodeFS.openSync(NodePath.join(OUT, "raw.jsonl"), "a");
const log = (...a: Array<unknown>) =>
  console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const record = (s: Record<string, unknown>) => NodeFS.writeSync(rawFile, `${JSON.stringify(s)}\n`);

const ENV: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(REGENT_|REX_BLOCK|REX_SESSION$|REX_WINDOW$|CLAUDE|CODEX_|PI_|NODE_OPTIONS$)/.test(k))
      continue;
    env[k] = v;
  }
  return {
    ...env,
    ...runnerEnv,
    REGENT_STATE_DIR: D.state,
    REGENT_CONFIG_DIR: D.config,
    FAKE_PI_LOG: NodePath.join(BENCH, "pi.log"),
    FAKE_PI_SESSION_DIR: D.sessions,
    PI_CODING_AGENT_DIR: D.pi,
    PATH: `${D.bin}:${process.env.PATH}`,
    // A login shell that prints no PATH: the Daemon keeps this PATH, so the fake pi wins.
    SHELL: "/usr/bin/true",
  };
})();

const sh = (cmd: string, args: ReadonlyArray<string>, opts: { ok?: boolean } = {}) => {
  const r = NodeChildProcess.spawnSync(cmd, args, {
    env: ENV,
    cwd: D.proj,
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  if (opts.ok !== false && r.status !== 0)
    throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r;
};
const regent = (...args: Array<string>) => sh(NodePath.join(D.bin, "regent"), args);
const rex = (...args: Array<string>) => sh("rex", ["--autostart=false", ...args]);
const rexJson = (...args: Array<string>) => {
  const dd = args.indexOf("--");
  const withJson =
    dd === -1 ? [...args, "--json"] : [...args.slice(0, dd), "--json", ...args.slice(dd)];
  return JSON.parse(rex(...withJson).stdout);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (t0: number, pred: () => boolean, what: string, timeoutMs = 15_000) => {
  for (;;) {
    if (pred()) return performance.now() - t0;
    if (performance.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      server.close(() => resolve(port));
    });
  });

// ---------- inspector ----------
interface Inspector {
  call: (method: string, params?: Record<string, unknown>) => Promise<any>;
  close: () => void;
}
const inspect = async (port: number): Promise<Inspector> => {
  let targets: Array<{ webSocketDebuggerUrl: string }> = [];
  for (let i = 0; i < 200 && !targets.length; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    } catch {
      await sleep(50);
    }
  }
  const ws = new WebSocket(targets[0]!.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let next = 1;
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const chunks: Array<string> = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.method === "HeapProfiler.addHeapSnapshotChunk") chunks.push(msg.params.chunk);
    if (msg.id === undefined) return;
    const w = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (msg.error) w?.reject(new Error(JSON.stringify(msg.error)));
    else w?.resolve(msg.result);
  };
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  return {
    call: async (method, params) => {
      if (method === "HeapProfiler.takeHeapSnapshot") {
        chunks.length = 0;
        await call(method, params);
        return chunks.join("");
      }
      return call(method, params);
    },
    close: () => ws.close(),
  };
};
/** Memory after two full GCs: what the TUI retains, and what the process holds. */
const memory = async (insp: Inspector) => {
  const usage = async () =>
    JSON.parse(
      (
        await insp.call("Runtime.evaluate", {
          expression: "JSON.stringify(process.memoryUsage())",
          returnByValue: true,
        })
      ).result.value,
    );
  const before = await usage();
  if (PASSIVE) {
    const mib = (b: number) => Math.round((b / 1048576) * 10) / 10;
    return { rss_before_gc_mib: mib(before.rss), heap_used_before_gc_mib: mib(before.heapUsed) };
  }
  await insp.call("HeapProfiler.collectGarbage");
  await insp.call("HeapProfiler.collectGarbage");
  const m = await usage();
  const mib = (b: number) => Math.round((b / 1048576) * 10) / 10;
  return {
    rss_before_gc_mib: mib(before.rss),
    heap_used_before_gc_mib: mib(before.heapUsed),
    rss_mib: mib(m.rss),
    heap_used_mib: mib(m.heapUsed),
    heap_total_mib: mib(m.heapTotal),
    external_mib: mib(m.external),
    array_buffers_mib: mib(m.arrayBuffers),
  };
};

// ---------- setup and cleanup ----------
let sessionId = "";
let daemonPid = 0;
let db: NodeSqlite.DatabaseSync | undefined;
const cleanup = () => {
  try {
    db?.close();
  } catch {}
  if (NodeFS.existsSync(NodePath.join(D.state, "daemon.json")))
    sh(NodePath.join(D.bin, "regent"), ["daemon", "stop"], { ok: false });
  if (!sessionId) {
    const listed = JSON.parse(
      sh("rex", ["--autostart=false", "ls", "--json"], { ok: false }).stdout || "{}",
    );
    sessionId = listed.sessions?.find((x: any) => x.label === SESSION_LABEL)?.session_id ?? "";
  }
  if (sessionId) sh("rex", ["--autostart=false", "kill", sessionId], { ok: false });
  if (daemonPid) {
    try {
      process.kill(daemonPid, 0);
      log(`daemon ${daemonPid} still alive after stop; sending SIGTERM`);
      process.kill(daemonPid, "SIGTERM");
    } catch {}
  }
  const left = sh("ps", ["-axo", "pid=,command="], { ok: false })
    .stdout.split("\n")
    .filter((l) => l.includes(BENCH));
  const leftSession =
    sessionId !== "" &&
    sh("rex", ["--autostart=false", "ls", "--json"], { ok: false }).stdout.includes(sessionId);
  NodeFS.writeFileSync(
    NodePath.join(OUT, "leftovers.json"),
    `${JSON.stringify({ processes: left.length, rexSessionLeft: leftSession }, null, 2)}\n`,
  );
  log(`cleanup: ${left.length} leftover processes, rex session left: ${leftSession}`);
  if (left.length === 0 && !argv.includes("--keep"))
    NodeFS.rmSync(BENCH, { recursive: true, force: true });
};
let cleaned = false;
const cleanupOnce = () => {
  if (cleaned) return;
  cleaned = true;
  cleanup();
};
process.on("SIGINT", () => {
  cleanupOnce();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanupOnce();
  process.exit(143);
});
process.on("exit", cleanupOnce);

const setup = () => {
  const node = process.execPath;
  const write = (p: string, s: string) => {
    NodeFS.writeFileSync(p, s);
    NodeFS.chmodSync(p, 0o755);
  };
  write(
    NodePath.join(D.bin, "pi"),
    `#!/bin/sh\nexec "${node}" "${NodePath.join(HERE, "..", "rex-hooks", "fake-pi.ts")}" "$@"\n`,
  );
  write(
    NodePath.join(D.bin, "regent"),
    `#!/bin/sh\nexec "${node}" "${NodePath.join(REPO, "bin", "regent.ts")}" "$@"\n`,
  );
  sh("git", ["init", "-q"]);
  sh("git", [
    "-c",
    "user.name=bench",
    "-c",
    "user.email=bench@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  ]);
  NodeFS.writeFileSync(
    NodePath.join(D.config, "projects", "bench.toml"),
    `root = "${D.proj}"\nrex_session = "${SESSION_LABEL}"\nworkspace_provider = "shared"\n[defaults]\nharness = "pi"\nmodel = "fake/model"\n`,
  );
  // A chat_enter/chat_leave pair that only reads its request, as a zoom script would: the TUI
  // spawns it on every visit, as #924's run did. --no-hooks leaves them unset.
  const hook = `["/bin/sh", "-c", "cat >/dev/null"]`;
  NodeFS.writeFileSync(
    NodePath.join(D.config, "config.toml"),
    `headless_idle_timeout_seconds = 0\n` +
      (HOOKS ? `[tui]\nchat_enter = ${hook}\nchat_leave = ${hook}\n` : ""),
  );
  const created = rexJson("new", SESSION_LABEL, "--window", "origin", "--", "/bin/sleep", "86400");
  sessionId = created.session_id;
  regent("daemon", "status");
  daemonPid = JSON.parse(NodeFS.readFileSync(NodePath.join(D.state, "daemon.json"), "utf8")).pid;
  db = new NodeSqlite.DatabaseSync(NodePath.join(D.state, "regent.sqlite"), { readOnly: true });
};

const thread = (name: string) =>
  db!
    .prepare("SELECT thread_id, session_ref FROM threads WHERE name = ? AND archived_at IS NULL")
    .get(name) as { thread_id: string; session_ref: string | null; turn_state: string } | undefined;

/** A Thread whose pi session holds `turns` synthetic turns and `recorded` Messages of Regent's. */
const ORDER: Array<string> = [];
const makeThread = async (name: string, turns: number, recorded: number) => {
  ORDER.push(name);
  regent("create", "--name", name, "noop");
  await until(performance.now(), () => !!thread(name)?.session_ref, `${name} session`, 30_000);
  const row = thread(name)!;
  writeSession(row.session_ref!, D.proj, turns, row.thread_id.length * 31 + turns);
  for (let i = 0; i < recorded; i++) regent("send", name, `noop ${i}: check the page and reply.`);
  return row.thread_id;
};

// ---------- the TUI ----------
interface Tui {
  block: string;
  window: string;
  pid: number;
  insp: Inspector;
}
const startTui = async (): Promise<Tui> => {
  const port = await freePort();
  const envArgs = [
    ...Object.keys(runnerEnv),
    "REGENT_STATE_DIR",
    "REGENT_CONFIG_DIR",
    "PATH",
    "PI_CODING_AGENT_DIR",
    "HOME",
    "LANG",
  ].flatMap((k) => ["--env", `${k}=${ENV[k] ?? ""}`]);
  const w = rexJson(
    "window",
    "new",
    "tui",
    "-s",
    sessionId,
    "--focus=false",
    "-c",
    D.proj,
    "--shell=none",
    ...envArgs,
    "--",
    process.execPath,
    `--inspect=127.0.0.1:${port}`,
    NodePath.join(REPO, "bin", "regent.ts"),
    "tui",
  );
  const insp = await inspect(port);
  const pid = (
    await insp.call("Runtime.evaluate", { expression: "process.pid", returnByValue: true })
  ).result.value as number;
  const block = w.block_ids[0];
  await until(performance.now(), () => screen(block).includes(FLEET), "TUI first frame");
  await sleep(1000);
  return { block, window: w.window_id, pid, insp };
};
const stopTui = async (tui: Tui) => {
  tui.insp.close();
  rex("send-key", "-b", tui.block, "escape");
  rex("send-key", "-b", tui.block, "q");
  await sleep(500);
  sh(
    "rex",
    [
      "--autostart=false",
      "api",
      "call",
      "session.close_window",
      JSON.stringify({ session_id: sessionId, window_id: tui.window }),
    ],
    { ok: false },
  );
};
const screen = (block: string) => rex("capture", "-b", block).stdout;
const cpuMs = (pid: number) => {
  const t = sh("ps", ["-o", "cputime=", "-p", String(pid)], { ok: false }).stdout.trim();
  const p = t.split(":").map(Number);
  return Math.round(
    (p.length === 3 ? p[0]! * 3600 + p[1]! * 60 + p[2]! : p[0]! * 60 + p[1]!) * 1000,
  );
};

/**
 * One phase: a fresh TUI visits the named Threads round-robin. Each visit selects the Thread, opens
 * its Chat (timed until its last line shows), optionally pages back, and leaves (timed until the
 * Fleet shows). Every `EVERY` visits, memory after a forced GC.
 */
const FLEET = "⏎ chat";
const phase = async (
  name: string,
  threads: ReadonlyArray<string>,
  recorded: number,
  scroll: boolean,
) => {
  log(`phase ${name}: ${threads.length} Threads, ${VISITS} visits`);
  const tui = await startTui();
  // The newest line of every Thread's Chat: the reply to its last Message.
  const shows = recorded ? `echo: noop ${recorded - 1}:` : "echo: [regent";
  const sample = async (visit: number) => {
    const m = await memory(tui.insp);
    record({ kind: "memory", phase: name, visit, cpu_ms: cpuMs(tui.pid), ...m });
    return m;
  };
  // Heap snapshots of synthetic data only; kept in the temp dir (--keep), not in results.
  const snapshot = async (label: string) => {
    if (!argv.includes("--snapshot")) return;
    await tui.insp.call("HeapProfiler.collectGarbage");
    const snap = await tui.insp.call("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
    NodeFS.writeFileSync(NodePath.join(BENCH, `${label}.heapsnapshot`), snap);
    log(`snapshot: ${NodePath.join(BENCH, `${label}.heapsnapshot`)}`);
  };
  await sample(-WARM);
  for (let visit = -WARM; visit < VISITS; visit++) {
    if (visit === 0) {
      await sample(0);
      await snapshot(`${name}-start`);
    }
    const target = threads[(visit + WARM) % threads.length]!;
    // Select it: the Fleet lists every Thread in creation order.
    // `home` does not move the Fleet's selection; `up` stops at the first Thread.
    rex("send-key", "-b", tui.block, ...Array<string>(ORDER.length).fill("up"));
    const downs = ORDER.indexOf(target);
    if (downs) rex("send-key", "-b", tui.block, ...Array<string>(downs).fill("down"));
    await sleep(30);
    const t0 = performance.now();
    rex("send-key", "-b", tui.block, "enter");
    let open = NaN;
    let ok = true;
    try {
      open = await until(
        t0,
        () => {
          const now = screen(tui.block);
          return now.includes(`bench / ${target}`) && now.includes(shows);
        },
        `${target} chat`,
      );
    } catch {
      ok = false;
    }
    let paged = NaN;
    if (scroll && ok) {
      const t1 = performance.now();
      for (let i = 0; i < SCROLL_PAGES; i++) {
        rex("send-key", "-b", tui.block, "pageup");
        await sleep(40);
      }
      paged = performance.now() - t1;
    }
    await sleep(100);
    const t2 = performance.now();
    rex("send-key", "-b", tui.block, "escape");
    let leave = NaN;
    try {
      leave = await until(t2, () => screen(tui.block).includes(FLEET), "fleet");
    } catch {
      ok = false;
    }
    record({
      kind: "visit",
      phase: name,
      visit,
      warmup: visit < 0,
      thread: threads.indexOf(target),
      open_ms: Math.round(open * 10) / 10,
      leave_ms: Math.round(leave * 10) / 10,
      ...(scroll ? { paged_ms: Math.round(paged) } : {}),
      ok,
    });
    if (!ok) log(`visit ${visit} to ${target} failed; screen:\n${screen(tui.block)}`);
    if (visit >= 0 && (visit + 1) % EVERY === 0) {
      const m = await sample(visit + 1);
      log(`  ${name} ${visit + 1}: ${JSON.stringify(m)}`);
    }
  }
  await snapshot(`${name}-end`);
  await stopTui(tui);
};

const main = async () => {
  setup();
  const meta = {
    kind: "meta",
    date: new Date().toISOString(),
    commit: sh("git", ["-C", REPO, "rev-parse", "--short", "HEAD"]).stdout.trim(),
    node: process.version,
    rex: rex("version").stdout.trim().split("\n")[0],
    cpu: NodeOS.cpus()[0]?.model,
    cores: NodeOS.cpus().length,
    mem_gib: Math.round(NodeOS.totalmem() / 2 ** 30),
    os: `${NodeOS.type()} ${NodeOS.release()}`,
    loadavg: NodeOS.loadavg().map((x) => Math.round(x * 10) / 10),
    visits: VISITS,
    every: EVERY,
    warm: WARM,
    turns: TURNS,
    threads: THREADS,
    recorded: RECORDED,
    scroll_pages: SCROLL_PAGES,
    hooks: HOOKS,
    passive: PASSIVE,
  };
  record(meta);
  log(JSON.stringify(meta));
  const empty: Array<string> = [];
  const full: Array<string> = [];
  for (let i = 0; i < THREADS; i++) {
    empty.push(`empty-${i}`);
    await makeThread(`empty-${i}`, 0, 0);
  }
  if (ONLY.includes("empty")) await phase("empty", empty, 0, false);
  for (let i = 0; i < THREADS; i++) {
    full.push(`long-${i}`);
    await makeThread(`long-${i}`, TURNS, RECORDED);
  }
  const bytes = full.reduce((n, name) => n + NodeFS.statSync(thread(name)!.session_ref!).size, 0);
  record({
    kind: "fixture",
    threads: THREADS,
    turns: TURNS,
    session_bytes_each: Math.round(bytes / THREADS),
  });
  if (argv.includes("--explore")) {
    // Ends when the Rex session is killed: the TUI's inspector socket was the last handle.
    const tui = await startTui();
    log(`explore: session ${sessionId} block ${tui.block}`);
    return new Promise<void>(() => {});
  }
  if (ONLY.includes("populated")) await phase("populated", full, RECORDED, false);
  if (ONLY.includes("scroll")) await phase("scroll", full, RECORDED, true);
  record({ kind: "end", loadavg: NodeOS.loadavg().map((x) => Math.round(x * 10) / 10) });
};

main().then(
  () => process.exit(0),
  (e) => {
    log(e);
    process.exit(1);
  },
);
