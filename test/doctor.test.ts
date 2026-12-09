/**
 * `regent doctor` (#15), driven through `runDoctor` over a fake machine: a temporary home with
 * Claude's files, a fake regent checkout, a managed-settings file, and fake `claude`, `pi`, and
 * `rex` commands on PATH. The last tests run the CLI in-process (`cliInProcess.ts`).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds a fake machine in temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { type Check, type DoctorHost, type Report, runDoctor } from "../src/doctor/doctor.ts";
import { REINSTALL_FIX } from "../src/doctor/probe.ts";
import { describeBuild } from "../src/buildIdentity.ts";
import { BUILD_VERSION, PROTOCOL_VERSION } from "../src/protocol.ts";
import { formatReport } from "../src/cli/doctor.ts";
import { makeCli } from "./cliInProcess.ts";
import { bootDaemon, tempStateDir } from "./harness.ts";

const write = (path: string, content: string, mode?: number) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, mode === undefined ? undefined : { mode });
};
const writeJson = (path: string, value: unknown) => write(path, JSON.stringify(value, null, 2));

const hookScript = (protocol: number) => `#!/usr/bin/perl\nmy $PROTOCOL = ${protocol};\n`;
/** As in plugins/regent/.mcp.json: a launcher inside the plugin, which finds the checkout. */
const MCP = {
  mcpServers: {
    regent: { command: "perl", args: ["${CLAUDE_PLUGIN_ROOT}/channel/regent-channel.pl"] },
  },
};

interface Machine {
  readonly root: string;
  readonly host: DoctorHost;
  readonly bin: string;
  readonly repo: string;
  readonly claudeDir: string;
  readonly installPath: string;
  /** Writes a plugin's files into `dir`. */
  readonly plugin: (dir: string) => void;
  readonly managedSettings: string;
  readonly stateFile: string;
  /** Puts a fake command on PATH that prints `output` and exits with `code`. */
  readonly command: (name: string, output: string, code?: number) => void;
  readonly project: (name: string, root: string) => void;
}

/** How doctor names the PATH it checks git and wt on when no daemon reports its own. */
const SHELL_PATH = "this shell's PATH (no daemon reported its own)";

/** Sets this process's PATH, the in-process daemon's; returns the one it replaced. */
const setProcessPath = (path: string | undefined) => {
  const before = process.env["PATH"];
  if (path === undefined) delete process.env["PATH"];
  else process.env["PATH"] = path;
  return before;
};

/** A machine where every check passes, for each test to break one thing in. */
const healthyMachine: Effect.Effect<Machine, never, Scope.Scope> = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgd-"))),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const stateDir = yield* tempStateDir;
  const home = NodePath.join(root, "home");
  const bin = NodePath.join(root, "bin");
  const repo = NodePath.join(root, "regent");
  const configDir = NodePath.join(root, "config");
  const claudeDir = NodePath.join(home, ".claude");
  const installPath = NodePath.join(claudeDir, "plugins", "cache", "regent", "regent", "0.0.0");
  const managedSettings = NodePath.join(
    root,
    "Library",
    "Application Support",
    "ClaudeCode",
    "managed-settings.json",
  );
  const stateFile = NodePath.join(home, ".claude.json");

  // The checkout: a marketplace listing the plugin, the plugin, and both adapters.
  writeJson(NodePath.join(repo, ".claude-plugin", "marketplace.json"), {
    name: "regent",
    plugins: [{ name: "regent", source: "./plugins/regent" }],
  });
  const plugin = (dir: string) => {
    writeJson(NodePath.join(dir, ".claude-plugin", "plugin.json"), { name: "regent" });
    write(NodePath.join(dir, "hooks", "regent-hook.pl"), hookScript(PROTOCOL_VERSION));
    write(NodePath.join(dir, "channel", "regent-channel.pl"), "");
    writeJson(NodePath.join(dir, ".mcp.json"), MCP);
  };
  plugin(NodePath.join(repo, "plugins", "regent"));
  // Claude's cache entry for a local plugin: an old copy it no longer reads.
  write(NodePath.join(installPath, "hooks", "regent-hook.pl"), hookScript(PROTOCOL_VERSION - 1));
  write(NodePath.join(repo, "src", "adapters", "claude", "main.ts"), "");
  write(NodePath.join(repo, "src", "adapters", "pi", "extension.ts"), "");
  write(NodePath.join(repo, "src", "adapters", "codex", "main.ts"), "");
  write(NodePath.join(repo, "src", "adapters", "opencode", "main.ts"), "");

  // Claude's records of the marketplace, the install, and the enabled plugin.
  writeJson(NodePath.join(claudeDir, "plugins", "known_marketplaces.json"), {
    regent: { source: { source: "directory", path: repo }, installLocation: repo },
  });
  writeJson(NodePath.join(claudeDir, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "regent@regent": [
        { scope: "user", installPath, version: "0.0.0", gitCommitSha: "abcdef0123" },
      ],
    },
  });
  writeJson(NodePath.join(claudeDir, "settings.json"), {
    enabledPlugins: { "regent@regent": true },
  });
  writeJson(managedSettings, {
    channelsEnabled: true,
    allowedChannelPlugins: [{ marketplace: "regent", plugin: "regent" }],
  });
  writeJson(stateFile, { projects: { [home]: { hasTrustDialogAccepted: true } } });

  const command = (name: string, output: string, code = 0) =>
    write(
      NodePath.join(bin, name),
      `#!/bin/sh\nprintf '%s\\n' '${output.replaceAll("'", "'\\''")}'\nexit ${code}\n`,
      0o755,
    );
  command("claude", "2.1.333 (Claude Code)");
  command("pi", "0.84.4");
  command("codex", "codex-cli 0.172.0");
  command("opencode", "opencode v2.4.6");
  write(NodePath.join(bin, "rex"), rexScript("1.0.1", "1.0.1"), 0o755);
  command("perl", "");
  command("git", "git version 2.47.1");

  const project = (name: string, projectRoot: string) => {
    NodeFS.mkdirSync(projectRoot, { recursive: true });
    write(NodePath.join(configDir, "projects", `${name}.toml`), `root = "${projectRoot}"\n`);
  };
  project("app", NodePath.join(home, "Dev", "app"));

  return {
    root,
    bin,
    repo,
    claudeDir,
    installPath,
    plugin,
    managedSettings,
    stateFile,
    command,
    project,
    host: {
      env: { PATH: bin },
      home,
      nodeVersion: "24.21.0",
      stateDir,
      configDir,
      platform: "darwin",
      systemRoot: root,
      repoRoot: repo,
      layout: "checkout",
      build: BUILD_VERSION,
    },
  };
});

/** A `rex` whose CLI and server report these versions (#755). */
const rexScript = (cli: string, server: string) =>
  [
    "#!/bin/sh",
    'if [ "$1 $2" = "server status" ]; then',
    `  printf '%s\\n' '{"rex_version":"${server}","api_revision":31}'`,
    "else",
    `  printf 'rex ${cli}\\ncommit: b070aae\\n'`,
    "fi",
    "",
  ].join("\n");

/** Another regent at `dir` that lists the plugin, which Claude's only marketplace names. */
const otherMarketplace = (machine: Machine, dir: string) => {
  writeJson(NodePath.join(dir, ".claude-plugin", "marketplace.json"), {
    name: "regent",
    plugins: [{ name: "regent", source: "./plugins/regent" }],
  });
  machine.plugin(NodePath.join(dir, "plugins", "regent"));
  writeJson(NodePath.join(machine.claudeDir, "plugins", "known_marketplaces.json"), {
    regent: { source: { source: "directory", path: dir }, installLocation: dir },
  });
};

/** Makes `dir` a git checkout whose one commit was made at `seconds`. */
const commitAt = (dir: string, seconds: number) => {
  // Without the caller's GIT_* variables, which a git hook sets to its own repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const date = `@${seconds} +0000`;
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "old"],
  ]) {
    NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
      env: { ...env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
      stdio: "ignore",
    });
  }
};

const check = (report: Report, id: string): Check => {
  const found = report.checks.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no ${id} check in ${JSON.stringify(report)}`);
  return found;
};

describe("regent doctor", () => {
  it.live("passes every check on a healthy machine", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const report = yield* runDoctor(machine.host);
      expect(report.checks.filter((c) => c.status !== "ok")).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.checks.map((c) => c.id)).toEqual([
        "node",
        "install",
        "claude",
        "claude-plugin",
        "adapter",
        "channel",
        "channel-allowlist",
        "pi",
        "pi-extension",
        "codex",
        "codex-adapter",
        "opencode",
        "opencode-adapter",
        "rex",
        "git",
        "daemon",
        "claude-trust",
      ]);
      expect(check(report, "claude").summary).toContain("2.1.333");
      expect(check(report, "daemon").summary).toContain("No daemon is running");
      expect(check(report, "install").summary).toBe(
        `No managed install at ${NodePath.join(machine.host.home, ".local", "share", "regent")}. Regent runs from the checkout at ${machine.repo}, build ${describeBuild(BUILD_VERSION)}.`,
      );
    }),
  );

  it.live("warns about a git older than 2.43 only when a project uses the wt preset", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      machine.command("git", "git version 2.39.5 (Apple Git-154)");
      const git = NodePath.join(machine.bin, "git");
      const before = yield* runDoctor(machine.host);
      expect(check(before, "git")).toEqual({
        id: "git",
        status: "ok",
        summary: `git 2.39.5 (${git}), first on ${SHELL_PATH}.`,
      });

      // A repo's .regent.toml may choose the preset, as the user's project file may.
      const root = NodePath.join(machine.host.home, "Dev", "site");
      machine.project("site", root);
      write(NodePath.join(root, ".regent.toml"), '[workspace]\npreset = "wt"\n');
      const after = yield* runDoctor(machine.host);
      const warned = check(after, "git");
      expect(warned).toMatchObject({
        status: "warn",
        summary: `git 2.39.5 (${git}) is first on ${SHELL_PATH}, and wt needs git 2.43 or newer. The wt preset fails for site.`,
      });
      expect(warned.fix).toContain("Homebrew's git first on PATH");
      expect(after.ok).toBe(true);

      // So may the user's project file.
      NodeFS.rmSync(NodePath.join(root, ".regent.toml"));
      expect(check(yield* runDoctor(machine.host), "git").status).toBe("ok");
      write(
        NodePath.join(machine.host.configDir, "projects", "site.toml"),
        `root = "${root}"\n[workspace]\npreset = "wt"\n`,
      );
      expect(check(yield* runDoctor(machine.host), "git").status).toBe("warn");

      machine.command("git", "git version 2.43.0");
      expect(check(yield* runDoctor(machine.host), "git").status).toBe("ok");
    }),
  );

  it.live("warns when git is not on PATH", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      NodeFS.rmSync(NodePath.join(machine.bin, "git"));
      expect(check(yield* runDoctor(machine.host), "git")).toMatchObject({
        status: "warn",
        summary: `git is not on ${SHELL_PATH}, so no delegate can get an isolated workspace.`,
      });
    }),
  );

  it.live("checks git and wt on the running daemon's PATH, not this shell's (#497)", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      // This shell finds Apple's git first, as a Rex pane does.
      machine.command("git", "git version 2.39.5 (Apple Git-154)");
      const root = NodePath.join(machine.host.home, "Dev", "site");
      machine.project("site", root);
      write(NodePath.join(root, ".regent.toml"), '[workspace]\npreset = "wt"\n');
      const shell = yield* runDoctor(machine.host);
      expect(check(shell, "git").status).toBe("warn");
      expect(check(shell, "wt")).toMatchObject({
        status: "warn",
        summary: `wt is not on ${SHELL_PATH}, so the wt preset fails for site.`,
      });

      // The daemon's PATH, from its login shell, has Homebrew's git and wt first. The daemon runs
      // in this process, so its PATH is this process's.
      const daemonBin = NodePath.join(machine.root, "daemon-bin");
      write(NodePath.join(daemonBin, "git"), "#!/bin/sh\necho 'git version 2.47.1'\n", 0o755);
      write(NodePath.join(daemonBin, "wt"), "#!/bin/sh\n", 0o755);
      yield* Effect.acquireRelease(
        Effect.sync(() => setProcessPath(`${daemonBin}${NodePath.delimiter}${machine.bin}`)),
        (before) => Effect.sync(() => setProcessPath(before)),
      );
      yield* bootDaemon({ stateDir: machine.host.stateDir });
      const daemon = yield* runDoctor(machine.host);
      expect(check(daemon, "git")).toEqual({
        id: "git",
        status: "ok",
        summary: `git 2.47.1 (${NodePath.join(daemonBin, "git")}), first on the daemon's PATH.`,
      });
      expect(check(daemon, "wt")).toEqual({
        id: "wt",
        status: "ok",
        summary: `wt (${NodePath.join(daemonBin, "wt")}), first on the daemon's PATH.`,
      });
    }),
  );

  it.live("fails an old Node", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const report = yield* runDoctor({ ...machine.host, nodeVersion: "22.9.0" });
      expect(check(report, "node")).toMatchObject({ status: "fail" });
      expect(report.ok).toBe(false);
    }),
  );

  it.live("fails when claude is not on PATH, and when it does not run", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      NodeFS.rmSync(NodePath.join(machine.bin, "claude"));
      const missing = check(yield* runDoctor(machine.host), "claude");
      expect(missing.status).toBe("fail");
      expect(missing.summary).toContain("not on PATH");

      machine.command("claude", "segfault", 3);
      const broken = check(yield* runDoctor(machine.host), "claude");
      expect(broken.status).toBe("fail");
      expect(broken.summary).toContain("exited with code 3");
    }),
  );

  it.live("fails pi older than 0.84.4, which lacks clear_queue", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      machine.command("pi", "pi v0.84.3");
      const old = check(yield* runDoctor(machine.host), "pi");
      expect(old.status).toBe("fail");
      expect(old.summary).toContain("clear_queue");
      expect(old.fix).toContain("0.84.4");

      machine.command("pi", "1.7.0");
      expect(check(yield* runDoctor(machine.host), "pi")).toMatchObject({ status: "ok" });
    }),
  );

  it.live("fails a missing pi extension", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters", "pi", "extension.ts"));
      expect(check(yield* runDoctor(machine.host), "pi-extension")).toMatchObject({
        status: "fail",
      });
    }),
  );

  it.live("fails codex older than 0.171.0", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      expect(check(yield* runDoctor(machine.host), "codex").summary).toBe("Codex 0.172.0.");

      machine.command("codex", "codex-cli 0.170.2");
      const old = check(yield* runDoctor(machine.host), "codex");
      expect(old.status).toBe("fail");
      expect(old.fix).toContain("0.171.0");
    }),
  );

  it.live("fails opencode older than 2.4.6", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      expect(check(yield* runDoctor(machine.host), "opencode").summary).toBe("OpenCode 2.4.6.");

      machine.command("opencode", "opencode v2.3.9");
      const old = check(yield* runDoctor(machine.host), "opencode");
      expect(old.status).toBe("fail");
      expect(old.fix).toContain("2.4.6");
    }),
  );

  it.live("warns about a missing harness no project defaults to, and skips its other checks", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      NodeFS.rmSync(NodePath.join(machine.bin, "pi"));
      NodeFS.rmSync(NodePath.join(machine.bin, "codex"));
      // Its other checks would fail too, but they no longer matter.
      NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters", "codex", "main.ts"));
      const report = yield* runDoctor(machine.host);
      expect(report.ok).toBe(true);
      expect(check(report, "pi")).toEqual({
        id: "pi",
        status: "warn",
        summary: "pi (`pi`) is not on PATH, so pi Threads cannot run. No project defaults to pi.",
        fix: "Install pi 0.84.4 or later and put it on PATH.",
      });
      expect(check(report, "codex")).toMatchObject({
        status: "warn",
        summary: expect.stringContaining("No project defaults to codex."),
      });
      expect(report.checks.filter((c) => c.status !== "ok").map((c) => c.id)).toEqual([
        "pi",
        "codex",
      ]);
      expect(report.checks.map((c) => c.id)).not.toContain("pi-extension");
      expect(report.checks.map((c) => c.id)).not.toContain("codex-adapter");
      expect(formatReport(report)).toMatch(/\nAll checks passed, with 2 warnings\.$/);
    }),
  );

  it.live("fails a missing harness a project defaults to", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const root = NodePath.join(machine.host.home, "Dev", "tools");
      machine.project("tools", root);
      write(
        NodePath.join(machine.host.configDir, "projects", "tools.toml"),
        `root = "${root}"\n[defaults]\nharness = "codex"\n`,
      );
      NodeFS.rmSync(NodePath.join(machine.bin, "codex"));
      const report = yield* runDoctor(machine.host);
      expect(report.ok).toBe(false);
      const missing = check(report, "codex");
      expect(missing.status).toBe("fail");
      expect(missing.summary).toBe("Codex (`codex`) is not on PATH, so Codex Threads cannot run.");
      expect(check(report, "codex-adapter").status).toBe("ok");
    }),
  );

  it.live(
    "fails a missing claude when a project names no harness, since Claude is the default",
    () =>
      Effect.gen(function* () {
        const machine = yield* healthyMachine;
        NodeFS.rmSync(NodePath.join(machine.bin, "claude"));
        expect(check(yield* runDoctor(machine.host), "claude").status).toBe("fail");

        // With no project, nothing defaults to Claude.
        NodeFS.rmSync(NodePath.join(machine.host.configDir, "projects", "app.toml"));
        const report = yield* runDoctor(machine.host);
        expect(check(report, "claude").status).toBe("warn");
        expect(report.checks.map((c) => c.id)).not.toContain("claude-plugin");
        expect(report.ok).toBe(true);
      }),
  );

  it.live("fails a missing OpenCode adapter", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters", "opencode", "main.ts"));
      expect(check(yield* runDoctor(machine.host), "opencode-adapter")).toMatchObject({
        status: "fail",
        fix: expect.stringContaining('checkout -- "src/adapters/opencode/main.ts"'),
      });
    }),
  );

  it.live("fails a missing Codex adapter", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters", "codex", "main.ts"));
      expect(check(yield* runDoctor(machine.host), "codex-adapter")).toMatchObject({
        status: "fail",
        fix: expect.stringContaining('checkout -- "src/adapters/codex/main.ts"'),
      });
    }),
  );

  it.live("fails a missing rex and warns when the Rex server is down", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      write(
        NodePath.join(machine.bin, "rex"),
        `#!/bin/sh\nif [ "$1" = ls ]; then echo "no server" >&2; exit 1; fi\necho "rex 1.0.1"\n`,
        0o755,
      );
      const down = check(yield* runDoctor(machine.host), "rex");
      expect(down.status).toBe("warn");
      expect(down.summary).toContain("server is not reachable");

      NodeFS.rmSync(NodePath.join(machine.bin, "rex"));
      const missing = check(yield* runDoctor(machine.host), "rex");
      expect(missing).toMatchObject({ status: "fail" });
      expect(missing.summary).toMatch(/^rex is not on this shell's PATH .*, nor in .*Rex\.app/);
    }),
  );

  it.live("fails a Rex CLI or server older than regent's floor (#755)", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const rex = NodePath.join(machine.bin, "rex");
      write(rex, rexScript("0.1.0-preview.22", "1.0.1"), 0o755);
      expect(check(yield* runDoctor(machine.host), "rex")).toMatchObject({
        status: "fail",
        summary: expect.stringMatching(
          /^Rex is too old for regent: the rex CLI is 0\.1\.0-preview\.22, older than 0\.1\.0-preview\.25\./,
        ),
        fix: expect.stringContaining("Upgrade Rex (the app and its server) to 1.0.0 or later"),
      });

      // A new CLI on a server started before the upgrade.
      write(rex, rexScript("1.0.1", "0.1.0-preview.22"), 0o755);
      expect(check(yield* runDoctor(machine.host), "rex")).toMatchObject({
        status: "fail",
        summary: expect.stringContaining(
          "the Rex server is 0.1.0-preview.22, older than 0.1.0-preview.25",
        ),
      });

      write(rex, rexScript("1.0.1", "0.1.0-preview.25"), 0o755);
      expect(check(yield* runDoctor(machine.host), "rex").status).toBe("ok");
    }),
  );

  it.live("finds rex in the Rex app, as a daemon started now would (#534)", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const rex = NodePath.join(machine.bin, "rex");
      const bundled = NodePath.join(
        machine.root,
        "Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex",
      );
      write(bundled, NodeFS.readFileSync(rex, "utf8"), 0o755);
      NodeFS.rmSync(rex);
      expect(check(yield* runDoctor(machine.host), "rex")).toEqual({
        id: "rex",
        status: "ok",
        summary: `Rex 1.0.1 (${bundled}), on ${SHELL_PATH}, server reachable, at 1.0.1.`,
      });
    }),
  );

  it.live("checks rex on the running daemon's PATH, not this shell's (#534)", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      // This shell is a Rex pane's, with rex on its PATH; the daemon's PATH has none.
      const daemonBin = NodePath.join(machine.root, "daemon-bin");
      NodeFS.mkdirSync(daemonBin);
      yield* Effect.acquireRelease(
        Effect.sync(() => setProcessPath(daemonBin)),
        (before) => Effect.sync(() => setProcessPath(before)),
      );
      yield* bootDaemon({ stateDir: machine.host.stateDir });
      const daemon = check(yield* runDoctor(machine.host), "rex");
      expect(daemon).toMatchObject({ status: "fail" });
      expect(daemon.summary).toMatch(/^rex is not on the daemon's PATH, nor in /);

      // Rex is installed, so a daemon started now would find it.
      write(
        NodePath.join(
          machine.root,
          "Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex",
        ),
        "#!/bin/sh\n",
        0o755,
      );
      expect(check(yield* runDoctor(machine.host), "rex")).toMatchObject({
        status: "fail",
        summary: expect.stringMatching(/^rex is not on the daemon's PATH, so .* It is in .*MacOS/),
        fix: "regent daemon restart",
      });
    }),
  );

  it.live("prints the commands that add the marketplace and install the plugin", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      NodeFS.rmSync(NodePath.join(machine.claudeDir, "plugins", "known_marketplaces.json"));
      const report = yield* runDoctor(machine.host);
      expect(check(report, "claude-plugin")).toMatchObject({
        status: "fail",
        fix: `claude plugin marketplace add ${JSON.stringify(machine.repo)} && claude plugin install regent@regent`,
      });
      expect(report.ok).toBe(false);
    }),
  );

  it.live("prints the install command when the marketplace is added but the plugin is not", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      writeJson(NodePath.join(machine.claudeDir, "plugins", "installed_plugins.json"), {
        version: 2,
        plugins: {},
      });
      expect(check(yield* runDoctor(machine.host), "claude-plugin")).toMatchObject({
        status: "fail",
        fix: "claude plugin install regent@regent",
      });
    }),
  );

  it.live("prints the enable command for a disabled plugin", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      writeJson(NodePath.join(machine.claudeDir, "settings.json"), {
        enabledPlugins: { "regent@regent": false },
      });
      expect(check(yield* runDoctor(machine.host), "claude-plugin")).toMatchObject({
        status: "fail",
        fix: "claude plugin enable regent@regent",
      });
    }),
  );

  it.live("reads Claude's files from CLAUDE_CONFIG_DIR when it is set", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const moved = NodePath.join(machine.root, "claude-config");
      NodeFS.renameSync(machine.claudeDir, moved);
      NodeFS.renameSync(machine.stateFile, NodePath.join(moved, ".claude.json"));
      const report = yield* runDoctor({
        ...machine.host,
        env: { ...machine.host.env, CLAUDE_CONFIG_DIR: moved },
      });
      expect(check(report, "claude-plugin")).toMatchObject({ status: "ok" });
      expect(check(report, "claude-trust")).toMatchObject({ status: "ok" });
    }),
  );

  it.live("fails a local plugin on another protocol, with the fix for a local marketplace", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      write(
        NodePath.join(machine.repo, "plugins", "regent", "hooks", "regent-hook.pl"),
        hookScript(PROTOCOL_VERSION - 1),
      );
      const mismatch = check(yield* runDoctor(machine.host), "adapter");
      expect(mismatch.status).toBe("fail");
      expect(mismatch.summary).toContain(`protocol ${PROTOCOL_VERSION - 1}`);
      expect(mismatch.fix).toContain(`git -C ${JSON.stringify(machine.repo)} pull`);
    }),
  );

  it.live("names an older checkout Claude reads the plugin from, and how to update it", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const other = NodePath.join(machine.root, "other-checkout");
      otherMarketplace(machine, other);
      commitAt(other, 1_700_000_000);
      const report = yield* runDoctor({ ...machine.host, build: "abc1234@1800000000" });
      const behind = check(report, "adapter");
      expect(behind.status).toBe("warn");
      expect(behind.summary).toMatch(
        /at build [0-9a-f]+ \(committed 2023-11-14T22:13:20Z\), older than this checkout's abc1234/,
      );
      expect(behind.fix).toBe(
        `Update that checkout (\`git -C ${JSON.stringify(other)} pull --ff-only\`, after committing any local changes that stop it), or point Claude at this one: claude plugin marketplace remove regent && claude plugin marketplace add ${JSON.stringify(machine.repo)} && claude plugin install regent@regent`,
      );
    }),
  );

  it.live("warns when Claude reads the plugin from another checkout", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const other = NodePath.join(machine.root, "other-checkout");
      otherMarketplace(machine, other);
      const report = yield* runDoctor(machine.host);
      expect(check(report, "claude-plugin").summary).toContain(
        NodePath.join(other, "plugins", "regent"),
      );
      expect(check(report, "adapter")).toMatchObject({
        status: "warn",
        fix: `claude plugin marketplace remove regent && claude plugin marketplace add ${JSON.stringify(machine.repo)} && claude plugin install regent@regent`,
      });
    }),
  );

  it.live("compares a copied plugin with its marketplace, and prints the update command", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      // A marketplace cloned from git: Claude runs its copy, not the marketplace folder.
      writeJson(NodePath.join(machine.claudeDir, "plugins", "known_marketplaces.json"), {
        regent: {
          source: { source: "github", repo: "example/regent" },
          installLocation: machine.repo,
        },
      });
      const update =
        "claude plugin marketplace update regent && claude plugin update regent@regent";
      const mismatch = check(yield* runDoctor(machine.host), "adapter");
      expect(mismatch).toMatchObject({ status: "fail", fix: update });
      expect(mismatch.summary).toContain(machine.installPath);

      machine.plugin(machine.installPath);
      expect(check(yield* runDoctor(machine.host), "adapter")).toMatchObject({ status: "ok" });

      write(
        NodePath.join(machine.installPath, "hooks", "regent-hook.pl"),
        `${hookScript(PROTOCOL_VERSION)}# an older hook\n`,
      );
      const stale = check(yield* runDoctor(machine.host), "adapter");
      expect(stale).toMatchObject({ status: "warn", fix: update });
      expect(stale.summary).toContain(NodePath.join("hooks", "regent-hook.pl"));
      expect(stale.summary).toContain("abcdef0");
    }),
  );

  it.live("fails a channel server entry that points at a missing file", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const mcp = NodePath.join(machine.repo, "plugins", "regent", ".mcp.json");
      writeJson(mcp, {
        mcpServers: {
          regent: { command: "perl", args: ["${CLAUDE_PLUGIN_ROOT}/../../server.ts"] },
        },
      });
      const channel = check(yield* runDoctor(machine.host), "channel");
      expect(channel.status).toBe("fail");
      expect(channel.summary).toContain(NodePath.join(machine.repo, "server.ts"));

      NodeFS.rmSync(mcp);
      expect(check(yield* runDoctor(machine.host), "channel")).toMatchObject({ status: "fail" });

      writeJson(mcp, MCP);
      NodeFS.rmSync(NodePath.join(machine.bin, "perl"));
      const noPerl = check(yield* runDoctor(machine.host), "channel");
      expect(noPerl.status).toBe("fail");
      expect(noPerl.summary).toContain("`perl`, which is not on PATH");
      machine.command("perl", "");

      writeJson(mcp, MCP);
      NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters", "claude", "main.ts"));
      expect(check(yield* runDoctor(machine.host), "channel")).toMatchObject({ status: "fail" });
    }),
  );

  it.live("prints the managed-settings fix, keeping other entries, and never writes the file", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const before = JSON.stringify({
        channelsEnabled: false,
        allowedChannelPlugins: [{ marketplace: "relay-local", plugin: "relay" }],
        other: 1,
      });
      write(machine.managedSettings, before);
      const allowlist = check(yield* runDoctor(machine.host), "channel-allowlist");
      expect(allowlist.status).toBe("fail");
      expect(allowlist.fix).toBe(
        [
          `sudo mkdir -p ${JSON.stringify(NodePath.dirname(machine.managedSettings))}`,
          `sudo tee ${JSON.stringify(machine.managedSettings)} >/dev/null <<'EOF'`,
          JSON.stringify(
            {
              channelsEnabled: true,
              allowedChannelPlugins: [
                { marketplace: "relay-local", plugin: "relay" },
                { marketplace: "regent", plugin: "regent" },
              ],
              other: 1,
            },
            null,
            2,
          ),
          "EOF",
        ].join("\n"),
      );
      expect(NodeFS.readFileSync(machine.managedSettings, "utf8")).toBe(before);

      NodeFS.rmSync(machine.managedSettings);
      const absent = check(yield* runDoctor(machine.host), "channel-allowlist");
      expect(absent.status).toBe("fail");
      expect(absent.summary).toContain("does not exist");
      expect(NodeFS.existsSync(machine.managedSettings)).toBe(false);

      write(machine.managedSettings, "{ not json");
      expect(check(yield* runDoctor(machine.host), "channel-allowlist")).toMatchObject({
        status: "fail",
      });
    }),
  );

  it.live("reports a running daemon's versions without starting one", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      yield* bootDaemon({ stateDir: machine.host.stateDir });
      const running = check(yield* runDoctor(machine.host), "daemon");
      expect(running.status).toBe("ok");
      expect(running.summary).toContain(`pid ${process.pid}`);
      expect(running.summary).toContain(`protocol ${PROTOCOL_VERSION}`);
    }),
  );

  it.live("warns about a daemon from an older build", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      yield* bootDaemon({
        stateDir: machine.host.stateDir,
        versions: { protocol: PROTOCOL_VERSION, build: "0000000@1" },
      });
      expect(BUILD_VERSION).toMatch(/@\d+$/);
      expect(check(yield* runDoctor(machine.host), "daemon")).toMatchObject({
        status: "warn",
        fix: "regent daemon restart",
      });
    }),
  );

  it.live("warns about an installed daemon that a checkout's build cannot be ordered against", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      yield* bootDaemon({
        stateDir: machine.host.stateDir,
        versions: { protocol: PROTOCOL_VERSION, build: "0.3.0" },
      });
      expect(BUILD_VERSION).toMatch(/@\d+$/);
      const daemon = check(yield* runDoctor(machine.host), "daemon");
      expect(daemon).toMatchObject({
        status: "warn",
        fix: "Run `regent daemon restart` to move the daemon to this CLI's build, or run Regent from the checkout or install that runs it.",
      });
      expect(daemon.summary).toContain(", build 0.3.0, which differs from this CLI's ");
      expect(daemon.summary).toContain("the two builds cannot be ordered");
    }),
  );

  it.live("fails a daemon on another protocol", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      yield* bootDaemon({
        stateDir: machine.host.stateDir,
        versions: { protocol: PROTOCOL_VERSION + 1, build: BUILD_VERSION },
      });
      const daemon = check(yield* runDoctor(machine.host), "daemon");
      expect(daemon.status).toBe("fail");
      expect(daemon.fix).toBe("regent daemon restart");
    }),
  );

  it.live(
    "warns about a project outside every Claude-trusted folder, and never writes the trust records",
    () =>
      Effect.gen(function* () {
        const machine = yield* healthyMachine;
        const elsewhere = NodePath.join(machine.root, "elsewhere", "lib");
        machine.project("lib", elsewhere);
        const trustedChild = NodePath.join(machine.root, "trusted", "deep", "tool");
        machine.project("tool", trustedChild);
        const records = JSON.stringify({
          projects: {
            [machine.host.home]: { hasTrustDialogAccepted: true },
            [NodePath.join(machine.root, "trusted")]: { hasTrustDialogAccepted: true },
            [NodePath.join(machine.root, "elsewhere")]: { hasTrustDialogAccepted: false },
          },
        });
        write(machine.stateFile, records);

        const report = yield* runDoctor(machine.host);
        const trust = report.checks.filter((c) => c.id === "claude-trust");
        expect(trust.map((c) => [c.project, c.status])).toEqual([
          ["app", "ok"],
          ["lib", "warn"],
          ["tool", "ok"],
        ]);
        expect(trust[1]!.summary).toContain("asks you to trust it");
        expect(report.ok).toBe(true);
        expect(NodeFS.readFileSync(machine.stateFile, "utf8")).toBe(records);
      }),
  );
});

/** The same machine, with regent installed from its package rather than checked out (#398). */
const installedMachine = Effect.map(healthyMachine, (machine) => ({
  ...machine,
  host: { ...machine.host, layout: "package" as const },
}));

const CHECKOUT_FIX = /\bgit -C\b|\bgit pull\b|checkout/;

describe("regent doctor from an install", () => {
  it.live("passes the adapter checks with Claude's marketplace added from the install", () =>
    Effect.gen(function* () {
      const machine = yield* installedMachine;
      const report = yield* runDoctor(machine.host);
      for (const id of [
        "claude-plugin",
        "adapter",
        "channel",
        "pi-extension",
        "codex-adapter",
        "opencode-adapter",
      ]) {
        expect(check(report, id).status, JSON.stringify(check(report, id))).toBe("ok");
      }
      expect(check(report, "adapter").summary).toContain("from this install");
    }),
  );

  it.live("adds the marketplace from the install when Claude knows none", () =>
    Effect.gen(function* () {
      const machine = yield* installedMachine;
      NodeFS.rmSync(NodePath.join(machine.claudeDir, "plugins", "known_marketplaces.json"));
      expect(check(yield* runDoctor(machine.host), "claude-plugin")).toMatchObject({
        status: "fail",
        fix: `claude plugin marketplace add ${JSON.stringify(machine.repo)} && claude plugin install regent@regent`,
      });
    }),
  );

  it.live("reinstalls regent for a missing adapter, and never names git or a checkout", () =>
    Effect.gen(function* () {
      const machine = yield* installedMachine;
      NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters", "pi", "extension.ts"));
      NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters", "codex", "main.ts"));
      yield* bootDaemon({
        stateDir: machine.host.stateDir,
        versions: { protocol: PROTOCOL_VERSION, build: "9999999@99999999999" },
        root: machine.repo,
      });
      const report = yield* runDoctor(machine.host);
      expect(check(report, "pi-extension")).toMatchObject({ status: "fail", fix: REINSTALL_FIX });
      expect(check(report, "codex-adapter")).toMatchObject({ status: "fail", fix: REINSTALL_FIX });
      expect(check(report, "daemon")).toMatchObject({ status: "warn", fix: REINSTALL_FIX });
      for (const found of report.checks) expect(found.fix ?? "").not.toMatch(CHECKOUT_FIX);
    }),
  );

  it.live(
    "says when Claude reads an older plugin from elsewhere, and points it at the install",
    () =>
      Effect.gen(function* () {
        const machine = yield* installedMachine;
        // An earlier install, under another npm prefix, that Claude's marketplace still names.
        const earlier = NodePath.join(machine.root, "old-prefix", "lib", "node_modules", "regent");
        otherMarketplace(machine, earlier);
        write(
          NodePath.join(earlier, "plugins", "regent", "hooks", "regent-hook.pl"),
          `${hookScript(PROTOCOL_VERSION)}# an older hook\n`,
        );
        const repoint = `claude plugin marketplace remove regent && claude plugin marketplace add ${JSON.stringify(machine.repo)} && claude plugin install regent@regent`;
        const behind = check(yield* runDoctor(machine.host), "adapter");
        expect(behind).toMatchObject({ status: "warn", fix: repoint });
        expect(behind.summary).toContain("this install's");
        expect(behind.summary).toContain(NodePath.join("hooks", "regent-hook.pl"));

        write(
          NodePath.join(earlier, "plugins", "regent", "hooks", "regent-hook.pl"),
          hookScript(PROTOCOL_VERSION - 1),
        );
        const refused = check(yield* runDoctor(machine.host), "adapter");
        expect(refused).toMatchObject({ status: "fail", fix: repoint });
      }),
  );

  it.live("names an older install Claude reads the plugin from by its version", () =>
    Effect.gen(function* () {
      const machine = yield* installedMachine;
      const earlier = NodePath.join(machine.root, "old-prefix", "lib", "node_modules", "regent");
      otherMarketplace(machine, earlier);
      writeJson(NodePath.join(earlier, "package.json"), { name: "regent", version: "0.2.0" });
      const behind = check(yield* runDoctor({ ...machine.host, build: "0.3.0" }), "adapter");
      expect(behind).toMatchObject({
        status: "warn",
        fix: `claude plugin marketplace remove regent && claude plugin marketplace add ${JSON.stringify(machine.repo)} && claude plugin install regent@regent`,
      });
      expect(behind.summary).toContain("at build 0.2.0, older than this install's 0.3.0");
    }),
  );

  it.live("points a plugin copied from another marketplace at the install", () =>
    Effect.gen(function* () {
      const machine = yield* installedMachine;
      writeJson(NodePath.join(machine.claudeDir, "plugins", "known_marketplaces.json"), {
        regent: {
          source: { source: "github", repo: "example/regent" },
          installLocation: machine.repo,
        },
      });
      machine.plugin(machine.installPath);
      expect(check(yield* runDoctor(machine.host), "adapter")).toMatchObject({
        status: "warn",
        fix: `claude plugin marketplace remove regent && claude plugin marketplace add ${JSON.stringify(machine.repo)} && claude plugin install regent@regent`,
      });
    }),
  );
});

describe("regent doctor CLI", () => {
  it.live("prints JSON, exits nonzero when a check fails, and starts no daemon", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      // The CLI reads the real checkout and managed settings, but this home has no plugin.
      NodeFS.rmSync(NodePath.join(machine.claudeDir, "plugins", "known_marketplaces.json"));
      const cli = makeCli({ root: machine.root, stateDir: machine.host.stateDir });
      const shell = {
        env: {
          HOME: machine.host.home,
          PATH: machine.bin,
          REGENT_CONFIG_DIR: machine.host.configDir,
        },
      };
      const run = yield* cli.run(["doctor", "--json"], shell);
      expect(run.code).toBe(1);
      const report = JSON.parse(run.stdout) as Report;
      expect(report.ok).toBe(false);
      expect(report.checks.find((c) => c.id === "claude-plugin")).toMatchObject({
        status: "fail",
      });
      expect(report.checks.find((c) => c.id === "claude")).toMatchObject({ status: "ok" });
      expect(cli.starts).toEqual([]);

      const human = yield* cli.run(["doctor"], shell);
      expect(human.code).toBe(1);
      expect(human.stdout).toMatch(/^FAIL {2}claude-plugin: .*\n {6}fix: claude plugin/m);
      expect(human.stdout).toMatch(/\n\d+ failed, \d+ warnings?\.\n$/);
    }),
  );
});

/** The build stamped into the fake managed install: a local build of commit abc1234. */
const INSTALLED_BUILD = "0.0.0-local.1796000000+abc1234";

/**
 * A managed install (#555) under the machine's home: a copy of its regent as the build
 * `abc1234`, and the `current` link to it.
 */
const managedInstall = (machine: Machine) => {
  const home = NodePath.join(machine.host.home, ".local", "share", "regent");
  const root = NodePath.join(home, "versions", "abc1234", "lib", "node_modules", "regent");
  NodeFS.cpSync(machine.repo, root, { recursive: true });
  writeJson(NodePath.join(root, "package.json"), { name: "regent", version: INSTALLED_BUILD });
  write(NodePath.join(home, "versions", "abc1234", ".install-complete"), INSTALLED_BUILD);
  const link = NodePath.join(home, "current");
  NodeFS.symlinkSync(root, link);
  return { link, root };
};

describe("regent doctor with a managed install (#555)", () => {
  it.live(
    "names the live install and its commit, and checks the adapters where the daemon runs",
    () =>
      Effect.gen(function* () {
        const machine = yield* healthyMachine;
        const install = managedInstall(machine);
        otherMarketplace(machine, install.link);
        // This checkout lacks the adapters: doctor must look in the daemon's install instead.
        NodeFS.rmSync(NodePath.join(machine.repo, "src", "adapters"), { recursive: true });
        yield* bootDaemon({ stateDir: machine.host.stateDir, root: install.root });

        const report = yield* runDoctor(machine.host);

        for (const id of [
          "install",
          "claude-plugin",
          "adapter",
          "channel",
          "pi-extension",
          "codex-adapter",
          "opencode-adapter",
          "daemon",
        ]) {
          expect(check(report, id).status, JSON.stringify(check(report, id))).toBe("ok");
        }
        expect(check(report, "install").summary).toBe(
          `Live install ${install.link}: ${install.root}, build ${describeBuild(INSTALLED_BUILD)}. The daemon runs it. This CLI runs from the checkout at ${machine.repo}, build ${describeBuild(BUILD_VERSION)}.`,
        );
        expect(describeBuild(INSTALLED_BUILD)).toContain("abc1234");
        expect(check(report, "pi-extension").summary).toContain(install.link);
        expect(check(report, "codex-adapter").summary).toContain(install.link);
        expect(check(report, "adapter").summary).toContain("from the daemon's Regent");
      }),
  );

  it.live("warns when the daemon runs from elsewhere, and when Claude's plugin does", () =>
    Effect.gen(function* () {
      const machine = yield* healthyMachine;
      const install = managedInstall(machine);
      otherMarketplace(machine, install.link);
      write(
        NodePath.join(install.root, "plugins", "regent", "hooks", "regent-hook.pl"),
        `${hookScript(PROTOCOL_VERSION)}# the install's hook\n`,
      );
      yield* bootDaemon({ stateDir: machine.host.stateDir, root: machine.repo });

      const report = yield* runDoctor(machine.host);

      expect(check(report, "install")).toMatchObject({
        status: "warn",
        summary: expect.stringContaining(
          `The daemon runs from ${machine.repo}, so every Thread loads its adapters from there.`,
        ),
        fix: `${JSON.stringify(NodePath.join(install.link, "bin", "regent.js"))} daemon restart`,
      });
      expect(check(report, "adapter")).toMatchObject({
        status: "warn",
        summary: expect.stringContaining(
          `Claude reads Regent's plugin from ${NodePath.join(install.link, "plugins", "regent")}, not from this checkout's`,
        ),
      });
    }),
  );
});
