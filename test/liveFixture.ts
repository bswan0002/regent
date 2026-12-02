/**
 * The opt-in Real-Harness contract suite's fixture (#16; #1, "Testing Decisions"): the real CLI,
 * Daemon, Rex, and Harnesses, in a trusted temp Project under `~/Dev`. Every `*.live.test.ts`
 * runs only with `REGENT_LIVE=1`; `pnpm test:live` sets it and runs them all.
 *
 * A fixture owns one Daemon state directory, one config directory, and one scratch Rex session
 * that its Projects' `rex_session` names. `cleanup` (each suite's `afterAll`) stops the Daemon,
 * which stops its Headless processes; kills the scratch Rex session, which hangs up any
 * Attached TUI; kills any hidden-birth Rex session left for its Threads; and removes the temp
 * folders and the Harnesses' transcripts of them. It runs on failure too.
 *
 * Prior art: t3code has no live suite. It tests its provider adapters by replaying recorded
 * provider transcripts (`packages/provider-testing/src/replayTranscript.ts`, commit 73c1866).
 * regent's handoffs depend on the real TUIs and on Rex, which a recording cannot stand in for,
 * so #1 asks for a live suite here; the linear-transcript checks are the handoff spike's
 * `chain.ts` and `pichain.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives real processes and reads real transcripts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { expect } from "@effect/vitest";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import { BUILD_VERSION } from "../src/protocol.ts";
import { BIN, runCli } from "./cliProcess.ts";

export const LIVE = process.env["REGENT_LIVE"] === "1";

/** Real turns take seconds to minutes. */
export const POLL = { timeout: 180_000, interval: 500 };

/** A whole scenario's ceiling: several real turns, each polled with `POLL`. */
export const SCENARIO_TIMEOUT = 900_000;

export const CLAUDE_MODEL = "claude-haiku-5-5";

/** Ben's default pi model, `provider/model`, from his pi settings. */
export const piDefaultModel = (): string => {
  const settings = JSON.parse(
    NodeFS.readFileSync(NodePath.join(NodeOS.homedir(), ".pi", "agent", "settings.json"), "utf8"),
  );
  return `${settings.defaultProvider}/${settings.defaultModel}`;
};

export const rex = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("rex", args, { encoding: "utf8" });

const rexLabels = () =>
  rex("ls")
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((label) => label !== "");

/** Whether the Rex session regent opens for a Thread's hidden-TUI birth is still open. */
export const birthSessionOpen = (threadId: string) =>
  rexLabels().includes(`regent-birth-${threadId}`);

/** Types a line into a Rex block, as Ben does. A block id names its session too. */
export const typeInto = (block: string, text: string) => {
  rex("send", "-s", block, "-b", block, text);
  // A paste and its Enter in one write read as a multi-line paste.
  NodeChildProcess.execFileSync("sleep", ["0.5"]);
  rex("send-key", "-s", block, "-b", block, "Enter");
};

export interface Chain {
  readonly roots: number;
  readonly leaves: number;
  readonly branchPoints: number;
}

/** The spikes' tree check: linear means one root, one leaf, and no entry with two children. */
const chainOf = (entries: ReadonlyArray<{ id: string; parent: string | null }>): Chain => {
  const children = new Map<string, number>();
  for (const entry of entries) {
    const parent = entry.parent ?? "ROOT";
    children.set(parent, (children.get(parent) ?? 0) + 1);
  }
  return {
    roots: children.get("ROOT") ?? 0,
    leaves: entries.filter((entry) => !children.has(entry.id)).length,
    branchPoints: [...children].filter(([id, count]) => id !== "ROOT" && count > 1).length,
  };
};

export const LINEAR: Chain = { roots: 1, leaves: 1, branchPoints: 0 };

/** Cleanup's ceiling: a Daemon stop with its grace period, Rex calls, and deletes. */
export const CLEANUP_TIMEOUT = 120_000;

const readJsonl = (file: string): Array<Record<string, any>> =>
  NodeFS.readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

/** The tool names of each `api-request-shape` row in a Claude Code transcript, by `shapeHash`. */
const toolsByShape = (
  rows: ReadonlyArray<Record<string, any>>,
): ReadonlyMap<string, ReadonlyArray<string>> =>
  new Map(
    rows
      .filter((row) => row.type === "api-request-shape")
      .map((row) => [row.shapeHash, row.shape.tools.map((tool: { name: string }) => tool.name)]),
  );

/** A Claude Code transcript's rows. */
export const claudeRows = (cwd: string, session: string) =>
  readJsonl(claudeTranscriptPath({}, cwd, session));

/**
 * The handoff spike's `chain.ts`, on a Claude Code transcript's main chain. Sidechain rows hang
 * off it by design (a subagent's own chain), so they are left out, as #10's check did.
 */
export const claudeChain = (rows: ReadonlyArray<Record<string, any>>): Chain =>
  chainOf(
    rows
      .filter((row) => typeof row.uuid === "string" && row.isSidechain !== true)
      .map((row) => ({ id: row.uuid, parent: row.parentUuid ?? null })),
  );

/**
 * Each query source's tool names in a Claude Code transcript, sorted: the union over its
 * `api-request` rows of the tools in the `api-request-shape` row each row's `shapeHash` names.
 */
export const claudeToolsBySource = (
  rows: ReadonlyArray<Record<string, any>>,
): ReadonlyMap<string, ReadonlyArray<string>> => {
  const shapes = toolsByShape(rows);
  const bySource = new Map<string, Set<string>>();
  for (const row of rows.filter((row) => row.type === "api-request")) {
    const names = bySource.get(row.querySource) ?? new Set<string>();
    for (const name of shapes.get(row.shapeHash) ?? []) names.add(name);
    bySource.set(row.querySource, names);
  }
  return new Map([...bySource].map(([source, names]) => [source, [...names].sort()]));
};

/**
 * The tools Claude Code listed to the model at a transcript's last `api-request`: the tools in
 * that request's `api-request-shape`, plus the deferred tools that `deferred_tools_delta`
 * attachments added up to then, less those they removed. On 2.1.334, a process brings the
 * recorded list in line with its own tools through these deltas
 * (`docs/research/sdk-birth-parity-2.1.334.md`).
 */
export const claudeListedTools = (
  rows: ReadonlyArray<Record<string, any>>,
): ReadonlyArray<string> => {
  const shapes = toolsByShape(rows);
  const deferred = new Set<string>();
  let lastRequestTools: ReadonlyArray<string> = [];
  for (const row of rows) {
    const attachment = row.type === "attachment" ? row.attachment : undefined;
    if (attachment?.type === "deferred_tools_delta") {
      for (const name of attachment.addedNames ?? []) deferred.add(name);
      for (const name of attachment.removedNames ?? []) deferred.delete(name);
    }
    if (row.type === "api-request") lastRequestTools = shapes.get(row.shapeHash) ?? [];
  }
  return [...new Set([...lastRequestTools, ...deferred])].sort();
};

/**
 * The handoff spike's `pichain.ts`, on a pi session file: its entry tree, and how many session
 * headers it has. A second header means pi forked or restarted the session in the file.
 */
export const piChain = (sessionFile: string): Chain & { readonly headers: number } => {
  const rows = readJsonl(sessionFile);
  return {
    ...chainOf(
      rows
        .filter((row) => typeof row.id === "string" && row.type !== "session")
        .map((row) => ({ id: row.id, parent: row.parentId ?? null })),
    ),
    headers: rows.filter((row) => row.type === "session").length,
  };
};

/** pi's session directory for a cwd, as pi names it. */
const piSessionDir = (cwd: string) =>
  NodePath.join(
    NodeOS.homedir(),
    ".pi",
    "agent",
    "sessions",
    `--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`,
  );

export interface LiveFixture {
  readonly rexSession: string;
  /** A trusted temp folder under `~/Dev`, and a Project on it. */
  readonly project: (
    name: string,
    defaults: { readonly harness: "claude" | "pi"; readonly model: string },
    parent?: string,
  ) => string;
  /** Adds TOML to a Project's file. */
  readonly appendProject: (name: string, toml: string) => void;
  /** Adds TOML to `config.toml`. */
  readonly appendConfig: (toml: string) => void;
  /** The config directory, for files `config.toml` names. */
  readonly configDir: string;
  /** Runs `regent ... --json` and parses its output. */
  readonly regent: (...args: Array<string>) => Promise<any>;
  readonly show: (ref: string) => Promise<any>;
  /** The Thread's latest turn, or undefined before its first. */
  readonly latestTurn: (ref: string) => Promise<any>;
  /** The latest turn's id, to wait for turns after it. */
  readonly mark: (ref: string) => Promise<string | undefined>;
  /** Waits until a turn started after `mark` is open, so a steer or interrupt can reach it. */
  readonly turnOpened: (ref: string, mark: string | undefined) => Promise<void>;
  /** Waits until `count` turns started after `mark` and the latest has ended; returns it. */
  readonly turnEnded: (ref: string, mark: string | undefined, count?: number) => Promise<any>;
  /**
   * Steer and interrupt, for real: sends `longTurn` (a prompt that runs a shell `sleep` for
   * `seconds`) and steers it, then sends it again and interrupts it with a Message that runs
   * as the next turn. It checks regent's outcomes, not what the model writes.
   */
  readonly steerAndInterrupt: (ref: string, longTurn: (seconds: number) => string) => Promise<void>;
  /**
   * Steers a Headless turn as soon as `show` reports it open: Claude's hook can open it before
   * the Supervisor has handled the Driver's turn start (#65). The steer must be read in that
   * turn, not run again as a turn of its own.
   */
  readonly steerEarly: (ref: string, longTurn: (seconds: number) => string) => Promise<void>;
  /** Waits until the Thread's Attached TUI has its live Adapter. */
  readonly attached: (ref: string) => Promise<any>;
  readonly cleanup: () => Promise<void>;
}

export const makeLiveFixture = (label: string): LiveFixture => {
  const made: Array<string> = [];
  const mkdir = (parent: string, prefix: string) => {
    const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(parent, prefix)));
    made.push(dir);
    return dir;
  };
  const stateDir = mkdir(NodeOS.tmpdir(), "rgl-");
  const configDir = mkdir(NodeOS.tmpdir(), "rglc-");
  NodeFS.mkdirSync(NodePath.join(configDir, "projects"));
  // Pinned to this run's build: a commit to the checkout mid-run would make later CLIs newer than
  // the Daemon, which refuses them while it is busy (#193).
  const env = {
    REGENT_STATE_DIR: stateDir,
    REGENT_CONFIG_DIR: configDir,
    REGENT_BUILD: BUILD_VERSION,
  };
  const rexSession = `regent-live-${label}-${process.pid}`;
  const threadIds: Array<string> = [];
  let rexStarted = false;

  const regent = async (...args: Array<string>) => {
    const run = await runCli([...args, "--json"], env);
    expect(run.stderr).toBe("");
    const result = JSON.parse(run.stdout);
    if (args[0] === "new" && typeof result.id === "string") threadIds.push(result.id);
    if (args[0] === "delegate" && typeof result.thread?.id === "string") {
      threadIds.push(result.thread.id);
    }
    return result;
  };

  const show = (ref: string) => regent("show", ref);
  const latestTurn = async (ref: string) => (await show(ref)).recentTurns[0];
  const mark = async (ref: string): Promise<string | undefined> => (await latestTurn(ref))?.id;
  const turnOpened = async (ref: string, after: string | undefined) => {
    const opened = async () => {
      const turn = await latestTurn(ref);
      return turn !== undefined && turn.id !== after && turn.status === "open";
    };
    await expect.poll(opened, POLL).toBe(true);
  };
  /**
   * Peeks at the Thread: `ready` once Peek is live, `started` when it reports a Headless tool
   * starting.
   */
  const peekTool = (ref: string) => {
    const peek = NodeChildProcess.spawn(process.execPath, [BIN, "peek", ref, "--json"], {
      env: { ...process.env, REGENT_THREAD: "", REGENT_TOKEN: "", ...env },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let onReady = () => {};
    const ready = new Promise<void>((resolve) => {
      onReady = resolve;
    });
    const started = new Promise<void>((resolve, reject) => {
      const done = (settle: () => void) => {
        clearTimeout(timer);
        peek.kill();
        settle();
      };
      // The ceiling every other wait has.
      // @effect-diagnostics-next-line globalTimers:off -- A plain Promise over a child process, as runCli is.
      const timer = setTimeout(
        () => done(() => reject(new Error(`Peek saw no tool start in ${ref}`))),
        POLL.timeout,
      );
      let buffer = "";
      peek.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.type === "snapshot") onReady();
          if (event.type === "activity" && event.kind === "tool-started") done(resolve);
        }
      });
    });
    return { ready, started };
  };
  const turnEnded = async (ref: string, after: string | undefined, count = 1) => {
    let thread: any;
    const settled = async () => {
      thread = await show(ref);
      const turns: Array<{ id: string; status: string }> = thread.recentTurns;
      const at = turns.findIndex((turn) => turn.id === after);
      return (at === -1 ? turns.length : at) >= count && turns[0]!.status !== "open";
    };
    await expect.poll(settled, POLL).toBe(true);
    return thread.recentTurns[0];
  };

  return {
    rexSession,
    project: (name, defaults, parent = NodePath.join(NodeOS.homedir(), "Dev")) => {
      const root = mkdir(parent, `regent-live-${label}-`);
      NodeFS.writeFileSync(
        NodePath.join(configDir, "projects", `${name}.toml`),
        `root = "${root}"\nrex_session = "${rexSession}"\n[defaults]\nharness = "${defaults.harness}"\nmodel = "${defaults.model}"\n`,
      );
      if (!rexStarted) {
        rex("new", rexSession, "--cwd", root);
        rexStarted = true;
      }
      return root;
    },
    appendProject: (name, toml) =>
      NodeFS.appendFileSync(NodePath.join(configDir, "projects", `${name}.toml`), toml),
    appendConfig: (toml) => NodeFS.appendFileSync(NodePath.join(configDir, "config.toml"), toml),
    configDir,
    regent,
    show,
    latestTurn,
    mark,
    turnOpened,
    turnEnded,
    steerEarly: async (ref, longTurn) => {
      const before = await mark(ref);
      await regent("send", ref, longTurn(10));
      // As fast as `show` answers, not at POLL's interval: the gap is short.
      const opened = async () => {
        const turn = await latestTurn(ref);
        return turn !== undefined && turn.id !== before && turn.status === "open";
      };
      await expect.poll(opened, { ...POLL, interval: 20 }).toBe(true);
      const steer = await regent("send", ref, "--mode", "steer", "Say OK, then go on.");
      expect(steer).toMatchObject({ outcome: "steer-requested" });
      const message = async () =>
        (await show(ref)).recentMessages.find(
          (candidate: { id: string }) => candidate.id === steer.messageId,
        );
      const ended = await turnEnded(ref, before);
      expect(ended, JSON.stringify(await show(ref))).toMatchObject({ status: "completed" });
      await expect.poll(message, POLL).toMatchObject({ outcome: "steered", status: "delivered" });
      // Read in that turn, the steer never runs again as a turn of its own. Claude would start
      // such a turn at once, well within the wait.
      await NodeTimersPromises.setTimeout(5_000);
      const thread = await show(ref);
      expect(thread.recentTurns[0].id, JSON.stringify(thread)).toBe(ended.id);
      expect(thread.turnState).toBe("idle");
    },
    steerAndInterrupt: async (ref, longTurn) => {
      // Headless, the steer waits for the turn's tool to start, so it lands mid-tool (`steerEarly`
      // covers one sent as the turn opens). Attached, Peek has no tool activity to wait for.
      const headless = (await show(ref)).mode === "headless";
      const steered = await mark(ref);
      const tool1 = headless ? peekTool(ref) : undefined;
      await tool1?.ready;
      await regent("send", ref, longTurn(15));
      await (tool1?.started ?? turnOpened(ref, steered));
      // A steer counts once the Harness echoes it (amendment 3 of #1), which may land just
      // after its turn ends.
      const steer = await regent("send", ref, "--mode", "steer", "Say OK, then go on.");
      expect(steer).toMatchObject({ outcome: "steer-requested" });
      const message = async () =>
        (await show(ref)).recentMessages.find(
          (candidate: { id: string }) => candidate.id === steer.messageId,
        );
      await expect.poll(message, POLL).toMatchObject({ outcome: "steered", status: "delivered" });
      const steeredTurn = await turnEnded(ref, steered);
      expect(steeredTurn, JSON.stringify(await show(ref))).toMatchObject({ status: "completed" });

      // Claude Code refuses a standalone `sleep` much past 20 s.
      const interrupted = await mark(ref);
      const tool2 = headless ? peekTool(ref) : undefined;
      await tool2?.ready;
      await regent("send", ref, longTurn(20));
      await (tool2?.started ?? turnOpened(ref, interrupted));
      expect(
        await regent("send", ref, "--mode", "interrupt", "Reply with just: after"),
      ).toMatchObject({ outcome: "interrupt-requested" });
      const next = await turnEnded(ref, interrupted, 2);
      const thread = await show(ref);
      const why = JSON.stringify(thread);
      expect(next, why).toMatchObject({ status: "completed" });
      expect(thread.recentTurns[1], why).toMatchObject({ status: "interrupted" });
      expect(thread.recentMessages[0], why).toMatchObject({
        outcome: "interrupted",
        status: "delivered",
      });
    },
    attached: async (ref) => {
      await expect.poll(async () => (await show(ref)).attach?.adapter ?? false, POLL).toBe(true);
      const thread = await show(ref);
      expect(thread).toMatchObject({ mode: "attached", lease: { holder: "attached" } });
      return thread;
    },
    // Best effort, step by step: one failed step must not leave the rest undone.
    cleanup: async () => {
      const failures: Array<string> = [];
      const attempt = async (step: string, run: () => unknown) => {
        try {
          await run();
        } catch (error) {
          failures.push(`${step}: ${String(error)}`);
        }
      };
      await attempt("daemon stop", () => runCli(["daemon", "stop"], env));
      const ours = new Set([rexSession, ...threadIds.map((id) => `regent-birth-${id}`)]);
      const open = () => rexLabels().filter((session) => ours.has(session));
      await attempt("rex ls", async () => {
        for (const session of open())
          await attempt(`rex kill ${session}`, () => rex("kill", session));
      });
      for (const dir of made) {
        await attempt(`remove ${dir}`, () => {
          NodeFS.rmSync(dir, { recursive: true, force: true });
          NodeFS.rmSync(NodePath.dirname(claudeTranscriptPath({}, dir, "x")), {
            recursive: true,
            force: true,
          });
          NodeFS.rmSync(piSessionDir(dir), { recursive: true, force: true });
        });
      }
      expect(failures).toEqual([]);
      expect(open()).toEqual([]);
    },
  };
};
