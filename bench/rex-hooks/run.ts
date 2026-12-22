#!/usr/bin/env node
/**
 * #924: Rex hook and layout overhead, shell with jq per field (A) vs one jq extraction (B) vs
 * rex do Lua (C). See README.md for the protocol and how to read the output.
 *
 * Everything runs against benchmark-owned resources only: a fresh REGENT_STATE_DIR and
 * REGENT_CONFIG_DIR in a temp dir, a fake pi (no inference), and one dedicated Rex session in
 * the running Rex server. Cleanup stops this run's Daemon (by its own state dir) and kills this
 * run's Rex session (by the id `rex new` returned), on exit, error, SIGINT and SIGTERM.
 *
 * Usage: node bench/rex-hooks/run.ts [--out DIR] [--only w1,w2,w2wt,w3chat,w3tui,w3layout,w3attach,w4] [--quick]
 */
// @effect-diagnostics nodeBuiltinImport:off -- A standalone benchmark script, no Effect runtime.
import { runnerEnv } from "../runner.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";

const { performance } = NodePerfHooks;
import * as NodeSqlite from "node:sqlite";

const HERE = import.meta.dirname;
const REPO = NodePath.resolve(HERE, "../..");
const VARIANTS = NodePath.join(HERE, "variants");
const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const QUICK = argv.includes("--quick");
const ONLY = new Set(
  (flag("--only") ?? "w1,w2,w2wt,w3chat,w3tui,w3layout,w3attach,w4").split(",").filter(Boolean),
);
const OUT = NodePath.resolve(
  flag("--out") ?? NodePath.join(HERE, "results", new Date().toISOString().replace(/[:.]/g, "-")),
);
const N = QUICK
  ? { warm: 1, w1: 6, w1att: 3, w2: 1, chat: 6, zoomed: 3, layout: 4, attach: 3, pairs: 2, tui: 6 }
  : {
      warm: 5,
      w1: 60,
      w1att: 20,
      w2: 3,
      chat: 100,
      zoomed: 30,
      layout: 50,
      attach: 30,
      pairs: 10,
      tui: 100,
    };
const V3 = ["a", "b", "c"] as const;

NodeFS.mkdirSync(OUT, { recursive: true });
const BENCH = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgb924-"));
const D = {
  state: NodePath.join(BENCH, "state"),
  config: NodePath.join(BENCH, "config"),
  bin: NodePath.join(BENCH, "bin"),
  countbin: NodePath.join(BENCH, "countbin"),
  stubbin: NodePath.join(BENCH, "stubbin"),
  proj: NodePath.join(BENCH, "proj"),
  wtproj: NodePath.join(BENCH, "wtproj"),
  payloads: NodePath.join(BENCH, "payloads"),
};
for (const d of Object.values(D)) NodeFS.mkdirSync(d, { recursive: true });
NodeFS.mkdirSync(NodePath.join(D.config, "projects"));
NodeFS.mkdirSync(NodePath.join(D.config, "roles"));
const HOOKLOG = NodePath.join(BENCH, "hooks.jsonl");
const COUNTLOG = NodePath.join(BENCH, "count.log");
const RTIME = NodePath.join(D.bin, "rtime");
const SESSION_LABEL = `bench924-${process.pid}`;

// ---------- raw output ----------
const rawFile = NodeFS.openSync(NodePath.join(OUT, "raw.jsonl"), "a");
const log = (...a: Array<unknown>) =>
  console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
type Sample = Record<string, unknown>;
const record = (s: Sample) => NodeFS.writeSync(rawFile, `${JSON.stringify(s)}\n`);

// ---------- env ----------
const baseEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      k.startsWith("REGENT_") ||
      k.startsWith("REX_BLOCK") ||
      k === "REX_SESSION" ||
      k === "REX_WINDOW"
    )
      continue;
    if (k.startsWith("CLAUDE") || k.startsWith("CODEX_") || k.startsWith("PI_")) continue;
    env[k] = v;
  }
  return {
    ...env,
    ...runnerEnv,
    REGENT_STATE_DIR: D.state,
    REGENT_CONFIG_DIR: D.config,
    FAKE_PI_LOG: NodePath.join(BENCH, "pi.log"),
    FAKE_PI_HANG_ALL: "1",
    PI_CODING_AGENT_DIR: NodePath.join(BENCH, "pi-agent"),
    PATH: `${D.bin}:${process.env.PATH}`,
    // A login shell that prints no PATH: the Daemon keeps this PATH, so the fake pi wins.
    SHELL: "/usr/bin/true",
  };
};
const ENV = baseEnv();

// ---------- process helpers ----------
interface Run {
  wall_us: number;
  user_us: number;
  sys_us: number;
  maxrss_bytes: number;
  code: number;
  stdout: string;
  stderr: string;
  /** performance.now() when the spawn was issued. */
  t0: number;
}
/** Runs argv under rtime; resolves when it exits. */
const timed = (
  cmd: ReadonlyArray<string>,
  opts: { input?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<Run> =>
  new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = NodeChildProcess.spawn(RTIME, cmd, {
      env: opts.env ?? ENV,
      cwd: opts.cwd ?? D.proj,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let meta = "";
    child.stdout!.on("data", (c) => (stdout += c));
    child.stderr!.on("data", (c) => (stderr += c));
    (child.stdio[3] as NodeJS.ReadableStream).on("data", (c) => (meta += c));
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve({ ...JSON.parse(meta), stdout, stderr, t0 });
      } catch {
        reject(new Error(`rtime gave no result for ${cmd.join(" ")}: ${stderr}`));
      }
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(opts.input ?? "");
  });
const sh = (
  cmd: string,
  args: ReadonlyArray<string>,
  opts: { input?: string; env?: NodeJS.ProcessEnv; cwd?: string; ok?: boolean } = {},
) => {
  const r = NodeChildProcess.spawnSync(cmd, args, {
    env: opts.env ?? ENV,
    cwd: opts.cwd ?? D.proj,
    input: opts.input,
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

/** Polls pred (sync) until true; returns ms since t0 at the first true, or throws. */
const until = async (t0: number, pred: () => boolean, what: string, timeoutMs = 30_000) => {
  for (;;) {
    if (pred()) return performance.now() - t0;
    if (performance.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(4);
  }
};

/** cputime in ms and rss in KiB of one pid, from ps. */
const psStat = (pid: number) => {
  const r = sh("ps", ["-o", "cputime=,rss=", "-p", String(pid)], { ok: false });
  const [cpu, rss] = r.stdout.trim().split(/\s+/);
  if (!cpu) return { cpu_ms: NaN, rss_kb: NaN };
  const parts = cpu.split(":").map(Number);
  const secs =
    parts.length === 3 ? parts[0]! * 3600 + parts[1]! * 60 + parts[2]! : parts[0]! * 60 + parts[1]!;
  return { cpu_ms: Math.round(secs * 1000), rss_kb: Number(rss) };
};

// ---------- setup ----------
let daemonPid = 0;
let rexServerPid = 0;
let sessionId = "";
let origin = "";
let sibling = "";
let db: NodeSqlite.DatabaseSync | undefined;
const cleanup = () => {
  try {
    db?.close();
  } catch {}
  if (NodeFS.existsSync(NodePath.join(D.state, "daemon.json"))) {
    sh(NodePath.join(D.bin, "regent"), ["daemon", "stop"], { ok: false });
  }
  // This run's session: by the id rex new returned, or by this run's unique label if that failed.
  if (!sessionId) {
    const listed = JSON.parse(
      sh("rex", ["--autostart=false", "ls", "--json"], { ok: false }).stdout || "{}",
    );
    sessionId = listed.sessions?.find((x: any) => x.label === SESSION_LABEL)?.session_id ?? "";
  }
  if (sessionId) sh("rex", ["--autostart=false", "kill", sessionId], { ok: false });
  // Report what is left; kill only the Daemon pid this run started, if it outlived `daemon stop`.
  if (daemonPid) {
    try {
      process.kill(daemonPid, 0);
      log(`daemon ${daemonPid} still alive after stop; sending SIGTERM`);
      process.kill(daemonPid, "SIGTERM");
    } catch {}
  }
  const ps = sh("ps", ["-axo", "pid=,command="], { ok: false }).stdout;
  const left = ps.split("\n").filter((l) => l.includes(BENCH));
  const sessions = sh("rex", ["--autostart=false", "ls", "--json"], { ok: false }).stdout;
  const leftSession = sessionId !== "" && sessions.includes(sessionId);
  NodeFS.writeFileSync(
    NodePath.join(OUT, "leftovers.json"),
    JSON.stringify({ processes: left.length, rexSessionLeft: leftSession }, null, 2),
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

const variantPath = (name: string) => NodePath.join(VARIANTS, name);
/** A hook or layout argv that logs its own rusage under label. */
const logged = (label: string, script: string) => [
  RTIME,
  "--log",
  HOOKLOG,
  "--label",
  label,
  script,
];
const toml = (argv: ReadonlyArray<string>) => `[${argv.map((a) => JSON.stringify(a)).join(", ")}]`;

const setup = () => {
  sh("cc", ["-O2", "-o", RTIME, NodePath.join(HERE, "rtime.c")]);
  const node = process.execPath;
  const write = (p: string, s: string, mode = 0o755) => {
    NodeFS.writeFileSync(p, s);
    NodeFS.chmodSync(p, mode);
  };
  write(
    NodePath.join(D.bin, "pi"),
    `#!/bin/sh\nexec "${node}" "${NodePath.join(HERE, "fake-pi.ts")}" "$@"\n`,
  );
  write(
    NodePath.join(D.bin, "regent"),
    `#!/bin/sh\nexec "${node}" "${NodePath.join(REPO, "bin", "regent.ts")}" "$@"\n`,
  );
  // Counting shims: each logs its name, then runs the real program.
  const real = (name: string) => sh("sh", ["-c", `command -v ${name}`]).stdout.trim();
  for (const name of ["jq", "rex", "regent", "node"]) {
    write(
      NodePath.join(D.countbin, name),
      `#!/bin/sh\necho ${name} >>"${COUNTLOG}"\nexec "${real(name)}" "$@"\n`,
    );
  }
  write(NodePath.join(D.stubbin, "regent"), `#!/bin/sh\nexit 0\n`);
  for (const p of [D.proj, D.wtproj]) {
    sh("git", ["init", "-q"], { cwd: p });
    sh(
      "git",
      [
        "-c",
        "user.name=bench",
        "-c",
        "user.email=bench@example.invalid",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init",
      ],
      { cwd: p },
    );
  }
  NodeFS.writeFileSync(
    NodePath.join(D.config, "projects", "bench.toml"),
    `root = "${D.proj}"\nrex_session = "${SESSION_LABEL}"\nworkspace_provider = "shared"\ndefault_role = "plain"\n[defaults]\nharness = "pi"\nmodel = "fake/model"\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(D.config, "projects", "benchwt.toml"),
    `root = "${D.wtproj}"\nrex_session = "${SESSION_LABEL}"\ndefault_role = "plain"\n[defaults]\nharness = "pi"\nmodel = "fake/model"\n`,
  );
  const layouts = [] as Array<string>;
  for (const kind of ["split", "tab"])
    for (const v of V3)
      layouts.push(
        `${kind}-${v} = ${toml(logged(`layout-${kind}-${v}`, variantPath(`${kind}.${v}.sh`)))}`,
      );
  NodeFS.writeFileSync(
    NodePath.join(D.config, "config.toml"),
    `headless_idle_timeout_seconds = 0\n[tui]\nchat_enter = ${toml([NodePath.join(D.config, "chat-zoom.sh")])}\nchat_leave = ${toml([NodePath.join(D.config, "chat-zoom.sh")])}\n[layouts]\n${layouts.join("\n")}\n`,
  );
  setChatVariant("c");
  NodeFS.writeFileSync(
    NodePath.join(D.config, "roles", "plain.toml"),
    `description = "bench: no hooks"\nisolation = "shared"\nlayout = "split-c"\n`,
  );
  for (const v of V3) {
    const fp = toml(logged(`follow-${v}`, variantPath(`follow-parent.${v}.sh`)));
    NodeFS.writeFileSync(
      NodePath.join(D.config, "roles", `reviewer-${v}.toml`),
      `description = "bench: follow-parent ${v}"\nisolation = "shared"\nlayout = "split-c"\n` +
        ["pre-start", "post-parent-attach", "post-parent-detach", "post-request-end"]
          .map((e) => `[hooks.${e}]\nfollow = ${fp}\n`)
          .join(""),
    );
    NodeFS.writeFileSync(
      NodePath.join(D.config, "roles", `child-${v}.toml`),
      `description = "bench: pre-start follow-parent ${v}"\nisolation = "shared"\nlayout = "split-c"\n[hooks.pre-start]\nfollow = ${fp}\n`,
    );
  }
  NodeFS.writeFileSync(
    NodePath.join(D.config, "roles", "capture.toml"),
    `description = "bench: capture the pre-start payload"\nisolation = "shared"\nlayout = "split-c"\n[hooks.pre-start]\ncapture = ["/bin/sh", "-c", "cat > \\"$0\\"", "${NodePath.join(D.payloads, "pre-start.json")}"]\n`,
  );

  // Rex: one dedicated session, an origin pane, and a sibling so zoom means something.
  rexServerPid = rexJson("whoami").pid;
  const created = rexJson("new", SESSION_LABEL, "--window", "origin", "--", "/bin/sleep", "86400");
  sessionId = created.session_id;
  origin = created.initial_windows[0].block_ids[0];
  sibling = rexJson(
    "split",
    "-s",
    sessionId,
    "-b",
    origin,
    "--split=right",
    "--focus=false",
    "--",
    "/bin/sleep",
    "86400",
  ).block_ids[0];
  regent("daemon", "status");
  daemonPid = JSON.parse(NodeFS.readFileSync(NodePath.join(D.state, "daemon.json"), "utf8")).pid;
  db = new NodeSqlite.DatabaseSync(NodePath.join(D.state, "regent.sqlite"), { readOnly: true });
};

const setChatVariant = (v: string) => {
  const link = NodePath.join(D.config, "chat-zoom.sh");
  NodeFS.rmSync(link, { force: true });
  NodeFS.symlinkSync(variantPath(`chat-zoom.${v}.sh`), link);
};

// ---------- state observation ----------
const q = <T>(sql: string, ...params: Array<string | number>) =>
  db!.prepare(sql).all(...params) as Array<T>;
const threadId = (name: string) =>
  q<{ thread_id: string }>(
    "select thread_id from threads where name = ? and archived_at is null",
    name,
  )[0]?.thread_id;
const attachRow = (id: string) =>
  q<{ status: string; block: string | null }>(
    "select status, block from attachments where thread_id = ?",
    id,
  )[0];
const running = (id: string) => attachRow(id)?.status === "running";
const openRequest = (id: string) =>
  q<{ request_id: string }>(
    "select request_id from requests where responder = ? and state = 'open'",
    id,
  )[0]?.request_id;
const hooksBusy = () =>
  q<{ n: number }>(
    "select count(*) n from effect_outbox where effect_type = 'hook.run' and status in ('pending','running') and available_at <= ?",
    Date.now(),
  )[0]!.n;
const hookLines = () =>
  NodeFS.existsSync(HOOKLOG)
    ? NodeFS.readFileSync(HOOKLOG, "utf8").split("\n").filter(Boolean).length
    : 0;
const hookRunsSince = (from: number): Array<any> =>
  !NodeFS.existsSync(HOOKLOG)
    ? []
    : NodeFS.readFileSync(HOOKLOG, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(from)
        .map((l) => JSON.parse(l));
interface View {
  windows: Array<{ window_id: string; zoomed_block_id?: string | null; blocks: Array<string> }>;
}
const view = (): View => {
  const v = rexJson("session", "inspect", sessionId);
  return {
    windows: v.windows.map((w: any) => ({
      window_id: w.window_id,
      zoomed_block_id: w.zoomed_block_id ?? null,
      blocks: (w.layers ?? []).flatMap((l: any) => (l.blocks ?? []).map((b: any) => b.block_id)),
    })),
  };
};
const windowOf = (v: View, block: string) => v.windows.find((w) => w.blocks.includes(block));
const blockLive = (v: View, block: string | null | undefined) => !!block && !!windowOf(v, block);

// ---------- daemon / rex server accounting per segment ----------
const segment = async <T>(name: string, body: () => Promise<T>) => {
  const d0 = psStat(daemonPid);
  const r0 = psStat(rexServerPid);
  const h0 = hookLines();
  const t0 = performance.now();
  const result = await body();
  const d1 = psStat(daemonPid);
  const r1 = psStat(rexServerPid);
  const hooks = hookRunsSince(h0);
  record({
    kind: "segment",
    segment: name,
    wall_ms: performance.now() - t0,
    daemon_cpu_ms: d1.cpu_ms - d0.cpu_ms,
    daemon_rss_kb_start: d0.rss_kb,
    daemon_rss_kb_end: d1.rss_kb,
    rex_server_cpu_ms: r1.cpu_ms - r0.cpu_ms,
    rex_server_rss_kb_end: r1.rss_kb,
    daemon_hook_runs: hooks.length,
    daemon_hook_cpu_ms: hooks.reduce((s, h) => s + (h.user_us + h.sys_us) / 1000, 0),
  });
  return result;
};

const cpuMs = (r: Run) => (r.user_us + r.sys_us) / 1000;
const sample = (base: Sample, r: Run, extra: Sample = {}) =>
  record({
    kind: "sample",
    ...base,
    wall_ms: r.wall_us / 1000,
    cpu_ms: cpuMs(r),
    user_ms: r.user_us / 1000,
    sys_ms: r.sys_us / 1000,
    maxrss_kb: Math.round(r.maxrss_bytes / 1024),
    code: r.code,
    ...extra,
  });
/** Rotating order so each variant runs first, second and third equally often. */
const rotation = <T>(items: ReadonlyArray<T>, round: number) =>
  items.map((_, i) => items[(i + round) % items.length]!);

// ---------- W1: startup and hook replay ----------
const w1 = async () => {
  // Capture real pre-start payloads: one with a headless parent, one with an attached parent.
  regent("create", "--name", "w1parent");
  const parentId = threadId("w1parent")!;
  regent("create", "--role", "capture", "--parent", "w1parent", "--name", "w1cap-headless");
  await until(
    performance.now(),
    () => NodeFS.existsSync(NodePath.join(D.payloads, "pre-start.json")),
    "capture hook",
  );
  await until(performance.now(), () => hooksBusy() === 0, "capture hook settled");
  const headless = NodeFS.readFileSync(NodePath.join(D.payloads, "pre-start.json"), "utf8");
  NodeFS.rmSync(NodePath.join(D.payloads, "pre-start.json"));
  regent("attach", "w1parent", "--rex-block", origin, "--layout", "split-c");
  await until(performance.now(), () => running(parentId), "w1parent running");
  regent("create", "--role", "capture", "--parent", "w1parent", "--name", "w1cap-attached");
  await until(
    performance.now(),
    () => NodeFS.existsSync(NodePath.join(D.payloads, "pre-start.json")),
    "capture hook 2",
  );
  await until(performance.now(), () => hooksBusy() === 0, "capture hook 2 settled");
  const attached = NodeFS.readFileSync(NodePath.join(D.payloads, "pre-start.json"), "utf8");
  // The replays attach this child: an idle Thread of the parent, as the payload names it.
  const childId = threadId("w1cap-attached")!;
  record({
    kind: "meta",
    what: "payload_bytes",
    headless: headless.length,
    attached: attached.length,
  });

  const startup: Record<string, { argv: Array<string>; input?: string }> = {
    "sh -c :": { argv: ["/bin/sh", "-c", ":"] },
    "jq .thread.id": { argv: ["jq", "-r", ".thread.id"], input: headless },
    "rex do -e return": { argv: ["rex", "do", "--autostart=false", "-e", "return"] },
    "rex do --args - (payload)": {
      argv: ["rex", "do", "--autostart=false", "--args", "-", "-e", "return rex.args.thread.id"],
      input: headless,
    },
    "rex session inspect": {
      argv: ["rex", "--autostart=false", "session", "inspect", sessionId, "--json"],
    },
    "node -e 0": { argv: [process.execPath, "-e", "0"] },
    "regent --version": { argv: [NodePath.join(D.bin, "regent"), "--version"] },
    "regent show (daemon call)": {
      argv: [NodePath.join(D.bin, "regent"), "show", "w1parent", "--json"],
    },
  };
  const names = Object.keys(startup);
  await segment("w1-startup", async () => {
    for (let round = 0; round < N.warm + N.w1; round++) {
      for (const name of rotation(names, round)) {
        const s = startup[name]!;
        const r = await timed(s.argv, { input: s.input });
        sample(
          { w: "w1", case: "startup", variant: name, rep: round - N.warm, warmup: round < N.warm },
          r,
        );
      }
    }
  });

  // Hook replay: headless parent (decides to do nothing), attached parent with regent stubbed
  // (the hook's own cost), attached parent with the real regent attach (plus the attach it starts).
  const stubEnv = { ...ENV, PATH: `${D.stubbin}:${ENV.PATH}` };
  await segment("w1-replay-headless", async () => {
    for (let round = 0; round < N.warm + N.w1; round++)
      for (const v of rotation(V3, round)) {
        const r = await timed([variantPath(`follow-parent.${v}.sh`)], { input: headless });
        sample(
          {
            w: "w1",
            case: "replay pre-start, headless parent",
            variant: v,
            rep: round - N.warm,
            warmup: round < N.warm,
          },
          r,
        );
      }
  });
  await segment("w1-replay-attached-stub", async () => {
    for (let round = 0; round < N.warm + N.w1; round++)
      for (const v of rotation(V3, round)) {
        const r = await timed([variantPath(`follow-parent.${v}.sh`)], {
          input: attached,
          env: stubEnv,
        });
        sample(
          {
            w: "w1",
            case: "replay pre-start, attached parent, regent stubbed",
            variant: v,
            rep: round - N.warm,
            warmup: round < N.warm,
          },
          r,
        );
      }
  });
  await segment("w1-replay-attached-real", async () => {
    for (let round = 0; round < N.warm + N.w1att; round++)
      for (const v of rotation(V3, round)) {
        const r = await timed([variantPath(`follow-parent.${v}.sh`)], { input: attached });
        let observed = NaN;
        let ok = r.code === 0;
        try {
          observed = await until(r.t0, () => running(childId), "child running");
          const v1 = view();
          const row = attachRow(childId)!;
          ok &&=
            blockLive(v1, row.block) &&
            windowOf(v1, row.block!) === windowOf(v1, attachRow(parentId)!.block!);
        } catch {
          ok = false;
        }
        sample(
          {
            w: "w1",
            case: "replay pre-start, attached parent, real regent attach",
            variant: v,
            rep: round - N.warm,
            warmup: round < N.warm,
          },
          r,
          { observed_ms: observed, ok },
        );
        regent("detach", childId);
        await until(performance.now(), () => !attachRow(childId), "child detached");
        const blockGone = attachRow(childId)?.block;
        void blockGone;
      }
  });
  // Subprocess counts: one replay each with counting shims first on PATH.
  const countEnv = { ...ENV, PATH: `${D.countbin}:${ENV.PATH}` };
  const counts = (label: string, run: () => Promise<unknown>) =>
    run().then(() => {
      const names = NodeFS.existsSync(COUNTLOG)
        ? NodeFS.readFileSync(COUNTLOG, "utf8").split("\n").filter(Boolean)
        : [];
      NodeFS.rmSync(COUNTLOG, { force: true });
      const by: Record<string, number> = {};
      for (const n of names) by[n] = (by[n] ?? 0) + 1;
      record({ kind: "count", case: label, execs: by });
    });
  for (const v of V3) {
    await counts(`follow-parent ${v}, headless parent`, () =>
      timed([variantPath(`follow-parent.${v}.sh`)], { input: headless, env: countEnv }),
    );
    await counts(`follow-parent ${v}, attached parent`, () =>
      timed([variantPath(`follow-parent.${v}.sh`)], { input: attached, env: countEnv }),
    );
    await until(performance.now(), () => running(childId), "child running (count)");
    regent("detach", childId);
    await until(performance.now(), () => !attachRow(childId), "child detached (count)");
    await counts(`follow-parent ${v}, post-parent-detach`, () =>
      timed([variantPath(`follow-parent.${v}.sh`)], {
        input: attached.replace('"event":"pre-start"', '"event":"post-parent-detach"'),
        env: countEnv,
      }),
    );
  }
  const chatEnv = { PATH: `${D.countbin}:${ENV.PATH}`, HOME: ENV.HOME, REX_BLOCK: origin };
  for (const v of V3) {
    const req = {
      version: 1,
      origin: { block: origin },
      thread: { id: parentId, name: "w1parent" },
      project: { name: "bench" },
    };
    let state: string | null = null;
    await counts(`chat-zoom ${v}, enter`, async () => {
      const r = await timed([variantPath(`chat-zoom.${v}.sh`)], {
        input: `${JSON.stringify({ ...req, event: "enter", state: null })}\n`,
        env: chatEnv,
      });
      state = r.stdout.trim() || null;
    });
    await counts(`chat-zoom ${v}, leave`, () =>
      timed([variantPath(`chat-zoom.${v}.sh`)], {
        input: `${JSON.stringify({ ...req, event: "leave", state })}\n`,
        env: chatEnv,
      }),
    );
  }
  for (const kind of ["split", "tab"])
    for (const v of V3) {
      const before = new Set(view().windows.flatMap((w) => w.blocks));
      await counts(`${kind} layout ${v}`, () =>
        timed([variantPath(`${kind}.${v}.sh`)], { input: layoutRequest("count"), env: countEnv }),
      );
      for (const b of view().windows.flatMap((w) => w.blocks)) if (!before.has(b)) closeBlock(b);
    }
  regent("archive", "w1parent");
  await until(performance.now(), () => !attachRow(parentId), "w1parent detached");
};

// ---------- W2: creates ----------
const w2 = async () => {
  const variants = ["ctl", ...V3] as const;
  const role = (v: string) => (v === "ctl" ? "plain" : `child-${v}`);
  let group = 0;
  for (let round = 0; round < 1 + N.w2; round++) {
    const warmup = round === 0;
    for (const mode of rotation(["seq idle", "seq task", "batch task"], round))
      for (const v of rotation(variants, round)) {
        group++;
        const names = Array.from({ length: 10 }, (_, i) => `w2-${group}-${i}`);
        const parent = `w2parent-${group}`;
        regent("create", "--name", parent);
        const h0 = hookLines();
        const d0 = psStat(daemonPid);
        const t0 = performance.now();
        let cli = { wall: 0, cpu: 0, rss: 0, fails: 0 };
        if (mode !== "batch task") {
          for (const name of names) {
            const task = mode === "seq task" ? ["noop task"] : [];
            const r = await timed([
              NodePath.join(D.bin, "regent"),
              "create",
              "--role",
              role(v),
              "--parent",
              parent,
              "--name",
              name,
              ...task,
            ]);
            cli.cpu += cpuMs(r);
            cli.rss = Math.max(cli.rss, r.maxrss_bytes);
            if (r.code !== 0) cli.fails++;
          }
        } else {
          const targets = JSON.stringify(names.map((name) => ({ name, task: "noop task" })));
          const r = await timed(
            [
              NodePath.join(D.bin, "regent"),
              "create",
              "--role",
              role(v),
              "--parent",
              parent,
              "--targets",
              "-",
            ],
            { input: targets },
          );
          cli.cpu += cpuMs(r);
          cli.rss = r.maxrss_bytes;
          if (r.code !== 0) cli.fails++;
        }
        cli.wall = performance.now() - t0;
        const expectHooks = v === "ctl" ? 0 : 10;
        const observed = await until(
          t0,
          () =>
            names.every((n) => threadId(n)) &&
            hookLines() - h0 >= expectHooks &&
            hooksBusy() === 0 &&
            (mode === "seq idle" || names.every((n) => !openRequest(threadId(n)!))),
          `w2 group ${group}`,
          60_000,
        ).catch((e) => {
          cli.fails++;
          log(
            String(e),
            q(
              "select effect_type, status from effect_outbox where status in ('pending','running') and available_at <= ?",
              Date.now(),
            ),
          );
          return NaN;
        });
        const d1 = psStat(daemonPid);
        const hooks = hookRunsSince(h0);
        record({
          kind: "sample",
          w: "w2",
          case: `create 10, ${mode}`,
          variant: v,
          rep: round - 1,
          warmup,
          wall_ms: observed,
          cli_exit_ms: cli.wall,
          cpu_ms: cli.cpu,
          maxrss_kb: Math.round(cli.rss / 1024),
          hook_runs: hooks.length,
          hook_cpu_ms: hooks.reduce((s, h) => s + (h.user_us + h.sys_us) / 1000, 0),
          hook_wall_ms_sum: hooks.reduce((s, h) => s + h.wall_us / 1000, 0),
          daemon_cpu_ms: d1.cpu_ms - d0.cpu_ms,
          daemon_rss_kb: d1.rss_kb,
          ok: cli.fails === 0 && hooks.every((h) => h.code === 0),
        });
        regent("archive", parent);
      }
  }
};

// Worktree creation: isolated (git worktree) vs shared, no hooks.
const w2wt = async () => {
  let group = 0;
  for (let round = 0; round < 1 + N.w2; round++)
    for (const iso of rotation(["shared", "isolated"], round)) {
      group++;
      const names = Array.from({ length: 5 }, (_, i) => `wt-${group}-${i}`);
      const d0 = psStat(daemonPid);
      const t0 = performance.now();
      let cpu = 0;
      for (const name of names) {
        const r = await timed([
          NodePath.join(D.bin, "regent"),
          "create",
          "--project",
          "benchwt",
          "--isolation",
          iso,
          "--name",
          name,
        ]);
        cpu += cpuMs(r);
      }
      const observed = await until(
        t0,
        () =>
          names.every(
            (n) =>
              q<{ s: string | null }>(
                "select workspace_state s from threads where name = ? and archived_at is null",
                n,
              )[0]?.s === (iso === "shared" ? null : "ready") ||
              (iso === "shared" && threadId(n) !== undefined),
          ),
        "workspaces",
        120_000,
      );
      record({
        kind: "sample",
        w: "w2",
        case: "create 5 idle, workspace",
        variant: iso,
        rep: round - 1,
        warmup: round === 0,
        wall_ms: observed,
        cpu_ms: cpu,
        daemon_cpu_ms: psStat(daemonPid).cpu_ms - d0.cpu_ms,
        ok: true,
      });
      for (const n of names) regent("archive", "--force", `benchwt:${n}`);
    }
};

// ---------- W3 ----------
const layoutRequest = (name: string) =>
  JSON.stringify({
    version: 1,
    thread: { id: "00000000-0000-0000-0000-000000000000", name },
    project: { name: "bench", root: D.proj, rexSession: SESSION_LABEL },
    harness: "pi",
    cwd: D.proj,
    origin: { block: origin },
    parent: null,
    requestedBy: "human",
    focus: false,
    command: ["/bin/sleep", "86400"],
  });
const closeArgs = (block: string) => [
  "api",
  "call",
  "block.close",
  JSON.stringify({ session_id: sessionId, block_id: block }),
];
const closeBlock = (block: string) => rex(...closeArgs(block));

const w3chat = async () => {
  const chatEnv = {
    PATH: ENV.PATH,
    HOME: ENV.HOME,
    TMPDIR: ENV.TMPDIR,
    LANG: ENV.LANG,
    REX_BLOCK: origin,
    REGENT_CONFIG_DIR: D.config,
    ...runnerEnv,
    REGENT_STATE_DIR: D.state,
  };
  const req = {
    version: 1,
    origin: { block: origin },
    thread: { id: "00000000-0000-0000-0000-000000000000", name: "chat" },
    project: { name: "bench" },
  };
  const zoomed = () => view().windows.find((w) => w.blocks.includes(origin))!.zoomed_block_id;
  const cases = [
    { name: "unzoomed", pre: null as string | null, n: N.chat },
    { name: "origin already zoomed", pre: origin, n: N.zoomed },
    { name: "sibling already zoomed", pre: sibling, n: N.zoomed },
  ];
  for (const c of cases) {
    if (c.pre) rex("zoom", c.pre, "--on");
    await segment(`w3-chat-${c.name}`, async () => {
      for (let round = 0; round < N.warm + c.n; round++)
        for (const v of rotation(V3, round)) {
          const script = variantPath(`chat-zoom.${v}.sh`);
          const enter = await timed([script], {
            input: `${JSON.stringify({ ...req, event: "enter", state: null })}\n`,
            env: chatEnv,
          });
          const state = enter.stdout.trim() || null;
          const zEnter = zoomed();
          const leave = await timed([script], {
            input: `${JSON.stringify({ ...req, event: "leave", state })}\n`,
            env: chatEnv,
          });
          const zLeave = zoomed();
          const okEnter =
            enter.code === 0 &&
            (c.pre ? zEnter === c.pre && state === null : zEnter === origin && state !== null);
          const okLeave = leave.code === 0 && zLeave === c.pre;
          const base = { w: "w3", variant: v, rep: round - N.warm, warmup: round < N.warm };
          sample({ ...base, case: `chat enter, ${c.name}` }, enter, { ok: okEnter });
          sample({ ...base, case: `chat leave, ${c.name}` }, leave, { ok: okLeave });
          if (!okLeave && zLeave !== c.pre) rex("zoom", c.pre ?? origin, c.pre ? "--on" : "--off");
        }
    });
    if (c.pre) rex("zoom", c.pre, "--off");
  }
};

const w3layout = async () => {
  for (const kind of ["split", "tab"] as const)
    await segment(`w3-layout-${kind}`, async () => {
      for (let round = 0; round < N.warm + N.layout; round++)
        for (const v of rotation(V3, round)) {
          const before = view();
          const r = await timed([variantPath(`${kind}.${v}.sh`)], {
            input: layoutRequest(`${kind}-${v}`),
          });
          const after = view();
          const fresh = after.windows
            .flatMap((w) => w.blocks)
            .filter((b) => !before.windows.some((w) => w.blocks.includes(b)));
          const originWindow = windowOf(after, origin)!;
          const ok =
            r.code === 0 &&
            fresh.length === 1 &&
            (kind === "split"
              ? originWindow.blocks.includes(fresh[0]!)
              : after.windows.findIndex((w) => w.blocks.includes(fresh[0]!)) ===
                after.windows.indexOf(originWindow) + 1);
          const base = { w: "w3", variant: v, rep: round - N.warm, warmup: round < N.warm };
          sample({ ...base, case: `${kind} open (layout script)` }, r, { ok });
          for (const b of fresh) {
            const closer = await timed(["rex", "--autostart=false", ...closeArgs(b)]);
            const gone = !blockLive(view(), b);
            sample({ ...base, case: `${kind} close (rex block.close)` }, closer, {
              ok: closer.code === 0 && gone,
            });
          }
        }
    });
};

const w3attach = async () => {
  regent("create", "--name", "w3att");
  const id = threadId("w3att")!;
  await segment("w3-attach", async () => {
    for (let round = 0; round < N.warm + N.attach; round++)
      for (const v of rotation(V3, round)) {
        const base = { w: "w3", variant: v, rep: round - N.warm, warmup: round < N.warm };
        const h0 = hookLines();
        const a = await timed([
          NodePath.join(D.bin, "regent"),
          "attach",
          "w3att",
          "--rex-block",
          origin,
          "--layout",
          `split-${v}`,
        ]);
        const aObs = await until(a.t0, () => running(id), "w3att running");
        const block = attachRow(id)!.block!;
        const v1 = view();
        const layoutRun = hookRunsSince(h0).find((h) => h.label === `layout-split-${v}`);
        sample({ ...base, case: "attach (split layout)" }, a, {
          observed_ms: aObs,
          layout_wall_ms: layoutRun ? layoutRun.wall_us / 1000 : NaN,
          layout_cpu_ms: layoutRun ? (layoutRun.user_us + layoutRun.sys_us) / 1000 : NaN,
          ok: a.code === 0 && windowOf(v1, block) === windowOf(v1, origin),
        });
        const d = await timed([NodePath.join(D.bin, "regent"), "detach", "w3att"]);
        const dRow = await until(d.t0, () => !attachRow(id), "w3att detached");
        const dPane = await until(d.t0, () => !blockLive(view(), block), "w3att pane closed");
        sample({ ...base, case: "detach" }, d, {
          observed_ms: dRow,
          pane_closed_ms: dPane,
          ok: d.code === 0,
        });
      }
  });
  regent("archive", "w3att");
};

/** The real TUI in a Rex pane, driven by keys; chat_enter/leave point at each variant in turn. */
const w3tui = async () => {
  regent("create", "--name", "w3tui-target");
  const tui = rexJson(
    "window",
    "new",
    "tui",
    "-s",
    sessionId,
    "--focus=false",
    "-c",
    D.proj,
    "--shell=none",
    ...envArgs(),
    "--",
    NodePath.join(D.bin, "regent"),
    "tui",
  );
  const tuiBlock = tui.block_ids[0];
  const side = rexJson(
    "split",
    "-s",
    sessionId,
    "-b",
    tuiBlock,
    "--split=right",
    "--focus=false",
    "--",
    "/bin/sleep",
    "86400",
  ).block_ids[0];
  void side;
  const zoomed = () => view().windows.find((w) => w.blocks.includes(tuiBlock))!.zoomed_block_id;
  await sleep(3000); // TUI first frame: not measured.
  const tuiPid = Number(
    sh("ps", ["-axo", "pid=,command="])
      .stdout.split("\n")
      .find(
        (l) =>
          l.includes(`${D.bin}/regent tui`) || (l.includes("regent.ts tui") && l.includes(REPO)),
      )
      ?.trim()
      .split(/\s+/)[0] ?? 0,
  );
  const rssStart = tuiPid ? psStat(tuiPid) : undefined;
  await segment("w3-tui", async () => {
    for (let round = 0; round < N.warm + N.tui; round++)
      for (const v of rotation(V3, round)) {
        setChatVariant(v);
        const base = { w: "w3", variant: v, rep: round - N.warm, warmup: round < N.warm };
        const h0 = hookLines();
        const t0 = performance.now();
        rex("send-key", "-b", tuiBlock, "enter");
        let enter = NaN;
        let ok = true;
        try {
          enter = await until(t0, () => zoomed() === tuiBlock, "tui chat zoom", 5000);
        } catch {
          ok = false;
        }
        const t1 = performance.now();
        rex("send-key", "-b", tuiBlock, "escape");
        let leave = NaN;
        try {
          leave = await until(t1, () => zoomed() === null, "tui chat unzoom", 5000);
        } catch {
          ok = false;
          rex("zoom", tuiBlock, "--off");
        }
        await sleep(50);
        void h0;
        record({
          kind: "sample",
          ...base,
          case: "TUI chat enter (key to zoom)",
          wall_ms: enter,
          ok,
        });
        record({
          kind: "sample",
          ...base,
          case: "TUI chat leave (key to unzoom)",
          wall_ms: leave,
          ok,
        });
      }
  });
  const rssEnd = tuiPid ? psStat(tuiPid) : undefined;
  record({
    kind: "meta",
    what: "tui",
    rss_kb_start: rssStart?.rss_kb,
    rss_kb_end: rssEnd?.rss_kb,
    cpu_ms: rssEnd && rssStart ? rssEnd.cpu_ms - rssStart.cpu_ms : NaN,
  });
  rex("send-key", "-b", tuiBlock, "q");
  await sleep(500);
  sh(
    "rex",
    [
      "--autostart=false",
      "api",
      "call",
      "session.close_window",
      JSON.stringify({ session_id: sessionId, window_id: tui.window_id }),
    ],
    { ok: false },
  );
  setChatVariant("c");
  regent("archive", "w3tui-target");
};
const envArgs = () =>
  [
    ...Object.keys(runnerEnv),
    "REGENT_STATE_DIR",
    "REGENT_CONFIG_DIR",
    "PATH",
    "PI_CODING_AGENT_DIR",
    "HOME",
    "LANG",
  ].flatMap((k) => ["--env", `${k}=${ENV[k] ?? ""}`]);

// ---------- W4: worker/reviewer pairs ----------
const w4 = async () => {
  let pair = 0;
  for (let round = 0; round < 1 + N.pairs; round++)
    await segment(`w4-round-${round}`, async () => {
      for (const v of rotation(V3, round)) {
        pair++;
        const warmup = round === 0;
        const base = { w: "w4", variant: v, rep: round - 1, warmup };
        const W = `w4-worker-${pair}`;
        const R = `w4-reviewer-${pair}`;
        regent("create", "--name", W);
        const wid = threadId(W)!;
        const wa = await timed([
          NodePath.join(D.bin, "regent"),
          "attach",
          W,
          "--rex-block",
          origin,
          "--layout",
          "split-c",
        ]);
        await until(wa.t0, () => running(wid), "worker running");
        const step = async (
          name: string,
          cmd: Array<string>,
          done: () => boolean,
          check: () => boolean,
          input?: string,
        ) => {
          const h0 = hookLines();
          const d0 = psStat(daemonPid);
          const r = await timed(cmd, { input });
          let observed = NaN;
          let ok = r.code === 0;
          try {
            observed = await until(r.t0, () => done() && hooksBusy() === 0, name);
            ok &&= check();
          } catch (e) {
            ok = false;
            log(
              `w4 ${name} ${v}: ${(e as Error).message}`,
              JSON.stringify({
                w: attachRow(wid),
                r: rid && attachRow(rid),
                busy: hooksBusy(),
                effects: q(
                  "select effect_type, status, last_error from effect_outbox where status in ('pending','running') and available_at <= ?",
                  Date.now(),
                ),
              }),
            );
          }
          const hooks = hookRunsSince(h0).filter(
            (h) => h.label.startsWith("follow-") || h.label.startsWith("layout-"),
          );
          sample({ ...base, case: name }, r, {
            observed_ms: observed,
            hook_runs: hooks.length,
            hook_cpu_ms: hooks.reduce((s, h) => s + (h.user_us + h.sys_us) / 1000, 0),
            hook_wall_ms_max: Math.max(0, ...hooks.map((h) => h.wall_us / 1000)),
            daemon_cpu_ms: psStat(daemonPid).cpu_ms - d0.cpu_ms,
            ok,
          });
          return ok;
        };
        let rid = "";
        const rRunning = () => {
          rid ||= threadId(R) ?? "";
          return rid !== "" && running(rid);
        };
        const sameWindow = () => {
          const vw = view();
          const rb = attachRow(rid)?.block;
          const wb = attachRow(wid)?.block;
          return blockLive(vw, rb) && blockLive(vw, wb) && windowOf(vw, rb!) === windowOf(vw, wb!);
        };
        await step(
          "reviewer pre-start: attach beside attached parent",
          [
            NodePath.join(D.bin, "regent"),
            "create",
            "--role",
            `reviewer-${v}`,
            "--parent",
            W,
            "--name",
            R,
            "review the change",
          ],
          rRunning,
          () => sameWindow() && !!openRequest(rid),
        );
        let rBlock = attachRow(rid)?.block ?? null;
        let wBlock = attachRow(wid)?.block ?? null;
        await step(
          "parent detach: untouched reviewer detaches",
          [NodePath.join(D.bin, "regent"), "detach", W],
          () => !attachRow(wid) && !attachRow(rid),
          () => {
            const vw = view();
            return !blockLive(vw, rBlock) && !blockLive(vw, wBlock);
          },
        );
        await step(
          "parent reattach, Request active: reviewer reopens",
          [
            NodePath.join(D.bin, "regent"),
            "attach",
            W,
            "--rex-block",
            origin,
            "--layout",
            "split-c",
          ],
          () => running(wid) && running(rid),
          () => sameWindow() && !!openRequest(rid),
        );
        rBlock = attachRow(rid)?.block ?? null;
        await step(
          "Request ends: reviewer detaches",
          [NodePath.join(D.bin, "regent"), "stop", R],
          () => !openRequest(rid) && !attachRow(rid),
          () => !blockLive(view(), rBlock) && running(wid),
        );
        await step(
          "parent detach, no Request",
          [NodePath.join(D.bin, "regent"), "detach", W],
          () => !attachRow(wid),
          () => !attachRow(rid),
        );
        wBlock = null;
        await step(
          "parent reattach, no Request: reviewer stays closed",
          [
            NodePath.join(D.bin, "regent"),
            "attach",
            W,
            "--rex-block",
            origin,
            "--layout",
            "split-c",
          ],
          () => running(wid),
          () => !attachRow(rid) && windowOf(view(), origin)!.blocks.length === 3,
        );
        void wBlock;
        regent("archive", W);
        await until(performance.now(), () => !attachRow(wid) && !attachRow(rid), "w4 cleanup");
        await until(
          performance.now(),
          () => windowOf(view(), origin)!.blocks.length === 2,
          "w4 panes closed",
        );
      }
    });
};

// ---------- main ----------
const meta = () => {
  const r = (cmd: string, args: Array<string>) => sh(cmd, args, { ok: false }).stdout.trim();
  return {
    kind: "meta",
    what: "environment",
    date: new Date().toISOString(),
    regent: r(NodePath.join(D.bin, "regent"), ["--version"]),
    commit: r("git", ["-C", REPO, "rev-parse", "HEAD"]),
    rex: r("rex", ["version"]).split("\n")[0],
    jq: r("jq", ["--version"]),
    node: process.version,
    sh: r("/bin/sh", ["--version"]).split("\n")[0],
    macos: r("sw_vers", ["-productVersion"]),
    cpu: r("sysctl", ["-n", "machdep.cpu.brand_string"]),
    ncpu: Number(r("sysctl", ["-n", "hw.ncpu"])),
    mem_gb: Number(r("sysctl", ["-n", "hw.memsize"])) / 2 ** 30,
    loadavg: NodeOS.loadavg(),
    n: N,
    concurrency: 1,
    only: [...ONLY],
  };
};

const main = async () => {
  setup();
  record(meta());
  log(`bench dir ${BENCH}, rex session ${SESSION_LABEL}, out ${OUT}`);
  const steps: Array<[string, () => Promise<void>]> = [
    ["w1", w1],
    ["w2", w2],
    ["w2wt", w2wt],
    ["w3chat", w3chat],
    ["w3layout", w3layout],
    ["w3attach", w3attach],
    ["w3tui", w3tui],
    ["w4", w4],
  ];
  for (const [name, fn] of steps) {
    if (!ONLY.has(name)) continue;
    log(`start ${name}`);
    const d = psStat(daemonPid);
    record({
      kind: "meta",
      what: "before",
      step: name,
      daemon_rss_kb: d.rss_kb,
      rex_server_rss_kb: psStat(rexServerPid).rss_kb,
      loadavg: NodeOS.loadavg(),
    });
    try {
      await fn();
    } catch (e) {
      record({
        kind: "error",
        step: name,
        message: String((e as Error).message).replaceAll(BENCH, "$BENCH"),
      });
      log(`${name} failed:`, e);
    }
    const d1 = psStat(daemonPid);
    record({
      kind: "meta",
      what: "after",
      step: name,
      daemon_rss_kb: d1.rss_kb,
      rex_server_rss_kb: psStat(rexServerPid).rss_kb,
      loadavg: NodeOS.loadavg(),
    });
  }
  log("done");
};

main().then(
  () => {
    cleanupOnce();
    process.exit(0);
  },
  (e) => {
    log(e);
    cleanupOnce();
    process.exit(1);
  },
);
