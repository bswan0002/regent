/**
 * The opt-in Real-harness contract suite's fixture (#16; #1, "Testing Decisions"): the real CLI,
 * daemon, Rex, and harnesses, in a trusted temp project under `~/Dev`. Every `*.live.test.ts`
 * runs only with `REGENT_LIVE=1`; `vp run test:live` sets it and runs them all.
 *
 * A fixture owns one daemon state directory, one config directory, and one scratch Rex session
 * that its projects' `rex_session` names. `cleanup` (each suite's `afterAll`) stops the daemon,
 * which stops its headless processes; kills the scratch Rex session, which hangs up any
 * attached TUI; and removes the temp folders and the harnesses' transcripts of them. It runs on failure too.
 * When it cannot run, because the run was stopped or its worker killed, the scratch Rex session
 * still closes and the temp folders still go when the test process exits (`onExit.ts`, #358, #498).
 *
 * `wt` reads a scratch Worktrunk config whose worktrees land in a temp folder, never the user's
 * own config and `~/wt` (#498).
 *
 * Its daemon starts as one a Rex action starts (#556): the CLIs the fixture runs get
 * `outsideTerminalEnv`, not the environment of the pane or shell that runs the suite.
 *
 * The user's notification sounds do not play: the daemon's PATH finds a silent `afplay` first
 * (#905, `silentSounds.ts`).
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
import * as Effect from "effect/Effect";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import {
  buildEnvironmentCaptureCommand,
  extractEnvironmentValues,
  loginShell,
} from "../src/daemon/loginShellPath.ts";
import { findOnPath } from "../src/doctor/probe.ts";
import { mergePathEntries } from "../src/env.ts";
import * as HostProcess from "../src/HostProcess.ts";
import { statePaths } from "../src/paths.ts";
import { BUILD_VERSION } from "../src/protocol.ts";
import type { MessageView, TurnView } from "../src/threads/operations.ts";
import { BIN, type CliRun, runCli } from "./cliProcess.ts";
import { turnAfter } from "./liveTurns.ts";
import { removeOnExit } from "./onExit.ts";
import {
  newScratchRexSession,
  REX,
  rex,
  rexSessionIds,
  type ScratchRexSession,
} from "./rexScratch.ts";
import { silencePath, silentSounds } from "./silentSounds.ts";

export const LIVE = process.env["REGENT_LIVE"] === "1";

/** Real turns take seconds to minutes. */
export const POLL = { timeout: 180_000, interval: 500 };

/** A whole scenario's ceiling: several real turns, each polled with `POLL`. */
export const SCENARIO_TIMEOUT = 900_000;

export const CLAUDE_MODEL = "claude-haiku-5-5";

/**
 * The one folder Codex's live cases run in. Codex's TUI asks to trust each new folder, and the
 * dialog takes whatever is typed, so a fixture's temp folder starts no turn (#844). Only the user
 * may answer it (`attachCodex.live.test.ts`).
 */
const CODEX_WORKSPACE =
  process.env["REGENT_LIVE_CODEX_WORKSPACE"] ??
  NodePath.join(NodeOS.homedir(), "Dev", ".regent-live-codex");
/** Whether Codex's live TUI cases can run here. */
export const CODEX_WORKSPACE_EXISTS = NodeFS.existsSync(CODEX_WORKSPACE);

/** The user's default pi model, `provider/model`, from their pi settings. */
export const piDefaultModel = (): string => {
  const settings = JSON.parse(
    NodeFS.readFileSync(NodePath.join(NodeOS.homedir(), ".pi", "agent", "settings.json"), "utf8"),
  );
  return `${settings.defaultProvider}/${settings.defaultModel}`;
};

export { REX, rex };

/** The PATH launchd gives an app it starts, such as Rex: no login shell has run. */
const LAUNCHD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * What launchd sets for an app, which a process the app starts inherits. `REX_SERVER` is not
 * launchd's, but names the Rex server the suite's scratch sessions are on, which the daemon's
 * layouts must reach.
 */
const SESSION_VARIABLES = [
  "REX_SERVER",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "SSH_AUTH_SOCK",
  "__CF_USER_TEXT_ENCODING",
];

/**
 * The environment of a CLI a Rex action starts (#556), and so of the daemon it starts: launchd's
 * PATH and session variables, and nothing a terminal or Rex pane added, such as `REX_BIN_DIR`'s
 * `rex` (#534). The daemon then puts its login shell's PATH first (#480). `REGENT_TEST_RUNNER_PID`
 * (`vite.config.ts`) goes too, so the daemon stops when the run does (#371). `SHELL` is the user's
 * login shell, wrapped so that PATH finds a silent `afplay` first (#905); PATH has it too, for a
 * daemon whose login shell fails and which keeps the PATH it started with.
 */
export const outsideTerminalEnv = (
  path = LAUNCHD_PATH,
  sounds = silentSounds(),
): Record<string, string> => {
  const env: Record<string, string> = { PATH: path };
  silencePath(env, sounds);
  for (const name of [...SESSION_VARIABLES, "REGENT_TEST_RUNNER_PID"]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  const shell = userLoginShell();
  if (shell !== undefined) env["SHELL"] = sounds.silentLoginShell(shell);
  return env;
};

/** The user's login shell, as the daemon finds it. */
const userLoginShell = (): string | undefined =>
  loginShell(
    Effect.runSync(Effect.service(HostProcess.Platform)),
    process.env,
    NodeOS.userInfo().shell ?? undefined,
  );

const rexLabels = () =>
  rex("ls")
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((label) => label !== "");

/** The Rex sessions whose label names a Thread. regent opens none for a Thread's birth. */
export const rexSessionsFor = (threadId: string) =>
  rexLabels().filter((label) => label.includes(threadId));

/** Types a line into a Rex block, as the user does. A block id names its session too. */
export const typeInto = (block: string, text: string) => {
  rex("send", "-s", block, "-b", block, text);
  // A paste and its Enter in one write read as a multi-line paste.
  NodeChildProcess.execFileSync("sleep", ["0.5"]);
  rex("send-key", "-s", block, "-b", block, "Enter");
};

export const screen = (block: string) => rex("capture", "-s", block, "-b", block, "--trim");

/** Waits for Codex's composer. It may ask to review the user's changed hooks; the answer writes no trust. */
export const codexReady = async (block: string) => {
  await expect
    .poll(() => {
      const text = screen(block);
      if (text.includes("Continue without trusting")) rex("send", "-s", block, "-b", block, "3");
      return text.includes("? for shortcuts");
    }, POLL)
    .toBe(true);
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

/** Cleanup's ceiling: a daemon stop with its grace period, Rex calls, and deletes. */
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

/**
 * What pi put into the turn that `prompt` started, from its session file: the user's message, then
 * each message pi added to the run, up to the turn's first answer. A custom message comes as
 * `custom:<customType>: <content>`.
 */
export const piTurnInput = (sessionFile: string, prompt: string): ReadonlyArray<string> => {
  const rows = readJsonl(sessionFile);
  const textOf = (content: unknown): string =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part: { text?: string }) => part.text ?? "").join("")
        : "";
  const start = rows.findIndex(
    (row) =>
      row.type === "message" &&
      row.message?.role === "user" &&
      textOf(row.message.content) === prompt,
  );
  if (start === -1) return [];
  const input: Array<string> = [];
  for (const row of rows.slice(start)) {
    if (row.type === "message" && row.message?.role === "assistant") break;
    if (row.type === "message") input.push(`${row.message.role}: ${textOf(row.message.content)}`);
    if (row.type === "custom_message")
      input.push(`custom:${row.customType}: ${textOf(row.content)}`);
  }
  return input;
};

/** pi's session directory for a cwd, as pi names it. */
export const piSessionDir = (cwd: string) =>
  NodePath.join(
    NodeOS.homedir(),
    ".pi",
    "agent",
    "sessions",
    `--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`,
  );

export interface LiveFixture {
  readonly rexSession: string;
  /** A trusted temp folder under `~/Dev`, and a project on it. */
  readonly project: (
    name: string,
    /** No model: the harness runs its own default (#245). */
    defaults: {
      readonly harness: "claude" | "pi" | "codex" | "opencode";
      readonly model?: string;
      readonly effort?: string;
    },
    parent?: string,
  ) => string;
  /** A Codex project named `name`, in the folder Codex trusts (`CODEX_WORKSPACE_EXISTS`). */
  readonly codexProject: (name: string) => void;
  /**
   * Every variable of each process the fixture runs, and of the daemon they start:
   * `outsideTerminalEnv`, then the fixture's own.
   */
  readonly env: Readonly<Record<string, string>>;
  /** Runs `regent` with `args`, in `env` alone, and returns how it ended. */
  readonly cli: (args: ReadonlyArray<string>, cwd?: string) => Promise<CliRun>;
  /**
   * Stops the daemon, so the next command starts one with `env` added to its own, which every
   * headless process it launches inherits.
   */
  readonly restartDaemonWith: (env: Readonly<Record<string, string>>) => Promise<void>;
  /**
   * A role's `[launch.env]` table, as TOML, whose PATH finds the `pi` that loads only regent's
   * extension (`piWithRegentOnly`). `project` writes it for `general`; a test that adds a pi role
   * adds it too.
   */
  readonly piShimLaunchEnv: (role: string) => string;
  /** The pid of each pi the shim started. */
  readonly piShimPids: () => ReadonlyArray<number>;
  readonly daemonLog: () => string;
  /**
   * Stops the daemon, so the next one reads its PATH from a scripted login shell that prints
   * the silent `afplay`'s folder (#905), then `path`, Node's and launchd's, instead of the user's
   * (`../src/daemon/loginShellPath.ts`).
   */
  readonly restartDaemonWithLoginPath: (path: ReadonlyArray<string>) => Promise<void>;
  /** Adds TOML to a project's file, after its `[defaults]` table. */
  readonly appendProject: (name: string, toml: string) => void;
  /** The config directory, for files `config.toml` names. */
  readonly configDir: string;
  /** The daemon's state directory. */
  readonly stateDir: string;
  /** Where `wt switch` puts worktrees, under the scratch Worktrunk config. */
  readonly wtWorktrees: string;
  /** Runs `regent ... --json` and parses its output. */
  readonly regent: (...args: Array<string>) => Promise<any>;
  /** A temp folder outside every project, in the system's temp folder unless `parent` says. */
  readonly scratch: (parent?: string) => string;
  /** A block in the scratch Rex session, which it starts if it has not: an origin to attach from. */
  readonly origin: () => string;
  /** `regent`, run in `cwd`. */
  readonly regentIn: (cwd: string, ...args: Array<string>) => Promise<any>;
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
   * Steers a headless turn as soon as `show` reports it open: Claude's hook can open it before
   * the Supervisor has handled the driver's turn start (#65). The steer must be read in that
   * turn, not run again as a turn of its own.
   */
  readonly steerEarly: (ref: string, longTurn: (seconds: number) => string) => Promise<void>;
  /** Waits until the Thread's attached TUI has its live adapter. */
  readonly attached: (ref: string) => Promise<any>;
  /** Waits until a TUI runs on the Thread's shared process (Codex, OpenCode); returns its block. */
  readonly sharedTui: (ref: string) => Promise<string>;
  readonly cleanup: () => Promise<void>;
}

/** The shim's log: the pid of each run, which `exec` keeps as pi's. pi sets its process title, so its argv is no evidence. */
const shimRuns = (dir: string) => NodePath.join(dir, "runs");

/**
 * Writes into `dir` a `pi` that loads regent's adapter and none of the user's pi extensions, and
 * returns `dir`. pi awaits each extension's `agent_end` handler before it reports `agent_end`
 * (pi 1.8.0), so the user's `sounds` extension held every turn open on `afplay` (#396). Their
 * codex-conversion extension also starts turns no delivery started (`origin: harness`): when an
 * interrupted `sleep` ends with pi idle, it sends the result with `triggerTurn` (#565).
 *
 * `dir` goes first on the daemon's PATH and on each fixture project's `general` role's
 * `[launch.env]` PATH (`piShimLaunchEnv`). The role's goes before the daemon's login-shell PATH
 * (#480, `threadEnv`), so a `pi` there cannot win. `--no-extensions` stops discovery only, so the
 * `-e` regent adds still loads; a role cannot pass it, as `PI_ROLE_LAUNCH` reserves it.
 *
 * The shim wraps the `pi` the daemon would run: the first on the login shell's PATH, else on this
 * process's, which a shell outside Rex may lack (#556).
 */
const piWithRegentOnly = (dir: string): string => {
  const pi = findOnPath("pi", { PATH: mergePathEntries(loginShellPath(), process.env["PATH"]) });
  if (pi !== undefined) {
    const shim = NodePath.join(dir, "pi");
    NodeFS.writeFileSync(
      shim,
      `#!/bin/sh\necho $$ >> '${shimRuns(dir)}'\nexec '${pi}' --no-extensions "$@"\n`,
      { mode: 0o755 },
    );
  }
  return dir;
};

/**
 * The user's login shell's PATH, read as the daemon reads it at its start
 * (`../src/daemon/loginShellPath.ts`), or undefined when the shell fails or prints none.
 */
const loginShellPath = (): string | undefined => {
  const shell = userLoginShell();
  if (shell === undefined) return undefined;
  try {
    const output = NodeChildProcess.execFileSync(
      shell,
      ["-ilc", buildEnvironmentCaptureCommand(shell, ["PATH"], LAUNCHD_PATH)],
      {
        encoding: "utf8",
        env: outsideTerminalEnv(),
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      },
    );
    return extractEnvironmentValues(output, ["PATH"]).PATH;
  } catch {
    return undefined;
  }
};

/** What a temp folder leaves behind: itself and the harnesses' transcripts of it. */
const cleanupPathsFor = (dir: string) => [
  dir,
  NodePath.dirname(claudeTranscriptPath({}, dir, "x")),
  piSessionDir(dir),
];

/**
 * A Worktrunk user config in `dir` that puts `wt switch`'s worktrees in `dir`, so the wt preset
 * reads none of the user's `~/.config/worktrunk` and writes nothing to their `~/wt` (#498).
 * `WORKTRUNK_CONFIG_PATH` and `WORKTRUNK_SYSTEM_CONFIG_PATH` override both config files' locations
 * (Worktrunk's `src/config/user/path.rs`); the system one is left missing.
 *
 * It first drops every `WORKTRUNK_*` variable this process inherited, as Worktrunk's own tests
 * do (`configure_cli_command` in `src/testing/mod.rs`): one such as `WORKTRUNK_WORKTREE_PATH`
 * outranks the config file, and every process the fixture starts inherits this one's environment.
 */
const scratchWorktrunk = (dir: string) => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("WORKTRUNK_")) delete process.env[name];
  }
  const worktrees = NodePath.join(dir, "worktrees");
  const config = NodePath.join(dir, "config.toml");
  NodeFS.writeFileSync(
    config,
    `worktree-path = "${worktrees}/{{ repo }}.{{ branch | sanitize }}"\n`,
  );
  return {
    worktrees,
    env: {
      WORKTRUNK_CONFIG_PATH: config,
      WORKTRUNK_SYSTEM_CONFIG_PATH: NodePath.join(dir, "system.toml"),
    },
  };
};

export const makeLiveFixture = (label: string): LiveFixture => {
  const made: Array<string> = [];
  const mkdir = (parent: string, prefix: string) => {
    const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(parent, prefix)));
    made.push(dir);
    removeOnExit(...cleanupPathsFor(dir));
    return dir;
  };
  const stateDir = mkdir(NodeOS.tmpdir(), "rgl-");
  const configDir = mkdir(NodeOS.tmpdir(), "rglc-");
  NodeFS.mkdirSync(NodePath.join(configDir, "projects"));
  const worktrunk = scratchWorktrunk(mkdir(NodeOS.tmpdir(), "rglw-"));
  const piShim = piWithRegentOnly(mkdir(NodeOS.tmpdir(), "rglb-"));
  const piShimLaunchEnv = (role: string) =>
    `[roles.${role}.launch.env]\nPATH = ${JSON.stringify(piShim)}\n`;
  const outside = outsideTerminalEnv();
  // Pinned to this run's build: a commit to the checkout mid-run would make later CLIs newer than
  // the daemon, which refuses them while it is busy (#193).
  const env: Record<string, string> = {
    ...outside,
    REGENT_STATE_DIR: stateDir,
    REGENT_CONFIG_DIR: configDir,
    REGENT_BUILD: BUILD_VERSION,
    PATH: [piShim, outside["PATH"]].join(NodePath.delimiter),
    ...worktrunk.env,
  };
  const rexSession = `regent-live-${label}-${process.pid}`;
  /** The scratch Rex session, once it is started. It closes when this process exits (#358). */
  let started: ScratchRexSession | undefined;
  const startRex = (cwd: string) => {
    started ??= newScratchRexSession(rexSession, ["--cwd", cwd]);
    return started.firstBlock;
  };

  const cli = (args: ReadonlyArray<string>, cwd?: string) =>
    runCli(args, env, cwd, { inherit: false });
  const regentIn = async (cwd: string | undefined, ...args: Array<string>) => {
    const run = await cli([...args, "--json"], cwd);
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout);
  };
  const regent = (...args: Array<string>) => regentIn(undefined, ...args);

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
   * Peeks at the Thread: `ready` once peek is live, `started` when it reports a headless tool
   * starting.
   */
  const peekTool = (ref: string) => {
    const peek = NodeChildProcess.spawn(process.execPath, [BIN, "peek", ref, "--json"], {
      env,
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
      /* oxlint-disable regent/no-real-time-wait-in-tests -- a live test's ceiling on a real `regent peek` process, not a wait; live tests run on real time. */
      // @effect-diagnostics-next-line globalTimers:off -- A plain Promise over a child process, as runCli is.
      const timer = setTimeout(
        () => done(() => reject(new Error(`Peek saw no tool start in ${ref}`))),
        POLL.timeout,
      );
      /* oxlint-enable regent/no-real-time-wait-in-tests */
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

  /**
   * Waits until the first turn after `after` that the harness did not start by itself
   * (`turnAfter`) is open, or has ended; returns it.
   */
  const nonHarnessTurn = async (
    ref: string,
    after: string | undefined,
    until: "open" | "ended",
  ) => {
    let found: TurnView | undefined;
    const reached = async () => {
      found = turnAfter<TurnView>((await show(ref)).recentTurns, after);
      return found !== undefined && (until === "open") === (found.status === "open");
    };
    await expect.poll(reached, POLL).toBe(true);
    return found!;
  };
  const messageById = async (ref: string, id: string): Promise<MessageView | undefined> =>
    (await show(ref)).recentMessages.find((candidate: MessageView) => candidate.id === id);

  return {
    rexSession,
    project: (name, defaults, parent = NodePath.join(NodeOS.homedir(), "Dev")) => {
      const root = mkdir(parent, `regent-live-${label}-`);
      NodeFS.writeFileSync(
        NodePath.join(configDir, "projects", `${name}.toml`),
        `root = "${root}"\nrex_session = "${rexSession}"\n${piShimLaunchEnv("general")}[defaults]\nharness = "${defaults.harness}"\n${defaults.model === undefined ? "" : `model = "${defaults.model}"\n`}${defaults.effort === undefined ? "" : `effort = "${defaults.effort}"\n`}`,
      );
      startRex(root);
      return root;
    },
    codexProject: (name) => {
      const root = NodeFS.realpathSync(CODEX_WORKSPACE);
      startRex(root);
      NodeFS.writeFileSync(
        NodePath.join(configDir, "projects", `${name}.toml`),
        `root = "${root}"\nrex_session = "${rexSession}"\n[defaults]\nharness = "codex"\nmodel = "gpt-6-luna"\neffort = "low"\n`,
      );
    },
    env,
    cli,
    restartDaemonWith: async (added) => {
      // None may run yet.
      await cli(["daemon", "stop"]);
      Object.assign(env, added);
    },
    piShimLaunchEnv,
    piShimPids: () =>
      NodeFS.existsSync(shimRuns(piShim))
        ? NodeFS.readFileSync(shimRuns(piShim), "utf8").split("\n").filter(Boolean).map(Number)
        : [],
    daemonLog: () => {
      const log = statePaths(stateDir).log;
      return NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "";
    },
    restartDaemonWithLoginPath: async (path) => {
      // Node by itself, for pi's launcher: its folder may hold other tools.
      const node = mkdir(NodeOS.tmpdir(), "rgln-");
      NodeFS.symlinkSync(process.execPath, NodePath.join(node, "node"));
      const loginPath = [silentSounds().bin, ...path, node, LAUNCHD_PATH].join(NodePath.delimiter);
      // Named `sh`, so the daemon captures its PATH the POSIX way.
      const shell = NodePath.join(mkdir(NodeOS.tmpdir(), "rgls-"), "sh");
      NodeFS.writeFileSync(
        shell,
        `#!/bin/sh\nPATH='${loginPath}'\nexport PATH\nexec /bin/sh -c "$2"\n`,
        { mode: 0o755 },
      );
      await cli(["daemon", "stop"]);
      env["SHELL"] = shell;
    },
    appendProject: (name, toml) =>
      NodeFS.appendFileSync(NodePath.join(configDir, "projects", `${name}.toml`), toml),
    configDir,
    stateDir,
    wtWorktrees: worktrunk.worktrees,
    regent,
    scratch: (parent = NodeOS.tmpdir()) => mkdir(parent, "rgls-"),
    origin: () => startRex(NodeOS.homedir()),
    regentIn,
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
      const message = () => messageById(ref, steer.messageId);
      const ended = await turnEnded(ref, before);
      expect(ended, JSON.stringify(await show(ref))).toMatchObject({ status: "completed" });
      await expect.poll(message, POLL).toMatchObject({ outcome: "steered", status: "delivered" });
      // Read in that turn, the steer never runs again as a turn of its own. Claude would start
      // such a turn at once, well within the wait.
      // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- proves real Claude starts no turn; an absence in another process marks no event to await.
      await NodeTimersPromises.setTimeout(5_000);
      const thread = await show(ref);
      expect(thread.recentTurns[0].id, JSON.stringify(thread)).toBe(ended.id);
      expect(thread.turnState).toBe("idle");
    },
    steerAndInterrupt: async (ref, longTurn) => {
      // Headless, the steer waits for the turn's tool to start, so it lands mid-tool (`steerEarly`
      // covers one sent as the turn opens). Attached, peek has no tool activity to wait for.
      // Turns are found by id and origin, not by place: the harness may start its own (#585).
      const headless = (await show(ref)).mode === "headless";
      const steered = await mark(ref);
      const tool1 = headless ? peekTool(ref) : undefined;
      await tool1?.ready;
      await regent("send", ref, longTurn(15));
      await (tool1?.started ?? nonHarnessTurn(ref, steered, "open"));
      // A steer counts once the harness echoes it (amendment 3 of #1), which may land just
      // after its turn ends.
      const steer = await regent("send", ref, "--mode", "steer", "Say OK, then go on.");
      expect(steer).toMatchObject({ outcome: "steer-requested" });
      await expect
        .poll(() => messageById(ref, steer.messageId), POLL)
        .toMatchObject({ outcome: "steered", status: "delivered" });
      const steeredTurn = await nonHarnessTurn(ref, steered, "ended");
      expect(steeredTurn, JSON.stringify(await show(ref))).toMatchObject({ status: "completed" });

      // Claude Code refuses a standalone `sleep` much past 20 s.
      const tool2 = headless ? peekTool(ref) : undefined;
      await tool2?.ready;
      await regent("send", ref, longTurn(20));
      // A harness turn's tool may end peek's wait too, so the interrupt also waits for this turn.
      await tool2?.started;
      const interrupted = (await nonHarnessTurn(ref, steeredTurn.id, "open")).id;
      const interrupt = await regent("send", ref, "--mode", "interrupt", "Reply with just: after");
      expect(interrupt).toMatchObject({ outcome: "interrupt-requested" });
      const next = await nonHarnessTurn(ref, interrupted, "ended");
      const thread = await show(ref);
      const why = JSON.stringify(thread);
      expect(next, why).toMatchObject({ status: "completed" });
      expect(
        thread.recentTurns.find((turn: TurnView) => turn.id === interrupted),
        why,
      ).toMatchObject({ status: "interrupted" });
      expect(await messageById(ref, interrupt.messageId), why).toMatchObject({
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
    sharedTui: async (ref) => {
      await expect.poll(async () => (await show(ref)).attach?.status, POLL).toBe("running");
      return (await show(ref)).attach.block;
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
      await attempt("daemon stop", () => cli(["daemon", "stop"]));
      // By the id it recorded, never by label or pattern (#358).
      const session = started;
      await attempt("rex ls", async () => {
        if (session !== undefined && rexSessionIds().includes(session.id)) {
          await attempt(`rex kill ${session.id}`, () => rex("kill", session.id));
        }
      });
      for (const dir of made) {
        await attempt(`remove ${dir}`, () => {
          for (const path of cleanupPathsFor(dir))
            NodeFS.rmSync(path, { recursive: true, force: true });
        });
      }
      expect(failures).toEqual([]);
      if (session !== undefined) expect(rexSessionIds()).not.toContain(session.id);
    },
  };
};
