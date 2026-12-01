/**
 * `regent doctor`: finds setup problems before they bite, and prints the fix for each (#15).
 * It only reads: it never runs sudo, edits Claude's config or trust records, or starts the
 * Daemon.
 *
 * Follows t3code's provider health probes (`apps/server/src/provider/ClaudeProvider.ts:708-790`,
 * `packages/provider-core/src/server/snapshotProbe.ts:155-203`, commit 73c1866): run
 * `<cli> --version` with a timeout, parse the first `x.y.z`, and report a status with a message
 * for each check rather than failing on the first. Deviations:
 * - t3code's `doctor` command (`apps/server/src/cli/doctor.ts`) inspects and repairs its
 *   database. regent's has nothing to repair yet, so it diagnoses only, and its checks are the
 *   ones #1 (story 95, 96) names.
 * - t3code's probe statuses are ready / warning / error per provider; regent's are ok / warn /
 *   fail per check, and only `fail` makes the command exit nonzero. Each check carries the
 *   exact command that fixes it.
 * - `compareVersions` stands in for t3code's `compareSemverVersions`
 *   (`packages/shared/src/semver.ts:97`): the versions compared here are plain `x.y.z`, so it
 *   skips prerelease ordering.
 * - `runCommand` follows `spawnAndCollect` but keeps no output byte cap: it runs only
 *   `--version`-style commands, and the timeout bounds them.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads Claude's and regent's files synchronously; none of them is large.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import packageJson from "../../package.json" with { type: "json" };
import { compareBuilds, describeBuild } from "../buildIdentity.ts";
import * as Connection from "../client/Connection.ts";
import * as Config from "../config/Config.ts";
import * as HostProcess from "../HostProcess.ts";
import { REGENT_ROOT, statePaths } from "../paths.ts";
import { PI_ADAPTER_EXTENSION } from "../pi/PiDriver.ts";
import { BUILD_VERSION, PROTOCOL_VERSION } from "../protocol.ts";

/** pi before 0.84.4 rejects `clear_queue`, which steer and interrupt need (#8). */
const MIN_PI_VERSION = "0.84.4";
/** package.json `engines.node`, the Node that runs the CLI and the Daemon (ADR-0009). */
const MIN_NODE_VERSION = packageJson.engines.node.replace(/^>=\s*/, "");

const PLUGIN = "regent";
const COMMAND_TIMEOUT = Duration.seconds(5);
const DAEMON_TIMEOUT = Duration.seconds(5);

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  /** Stable, for `--json` readers: `node`, `claude`, `pi`, `rex`, `claude-plugin`, ... */
  readonly id: string;
  readonly status: CheckStatus;
  readonly summary: string;
  /** What to run or change, when the status is not ok. */
  readonly fix?: string;
  /** The Project a `claude-trust` check is about. */
  readonly project?: string;
}

export interface Report {
  /** False when any check failed. Warnings do not count. */
  readonly ok: boolean;
  readonly checks: ReadonlyArray<Check>;
}

/** Where doctor looks. Tests point every path at a temporary directory. */
export interface DoctorHost {
  /** PATH, CLAUDE_CONFIG_DIR, and anything else the probed commands read. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly nodeVersion: string;
  readonly stateDir: string;
  readonly configDir: string;
  readonly managedSettingsPath: string;
  /** The regent checkout: the Claude marketplace, the plugin, and the channel server. */
  readonly repoRoot: string;
  /** The pi extension the pi Driver loads with `-e`. */
  readonly piExtension: string;
}

/** Claude Code's managed settings file, where the channel allowlist lives. */
const managedSettingsPathFor = (platform: NodeJS.Platform): string =>
  platform === "darwin"
    ? "/Library/Application Support/ClaudeCode/managed-settings.json"
    : "/etc/claude-code/managed-settings.json";

/** The host this process runs on. */
export const currentHost = Effect.fn("doctor.currentHost")(function* (
  input: Omit<DoctorHost, "managedSettingsPath" | "repoRoot" | "piExtension">,
) {
  const platform = yield* HostProcess.Platform;
  return {
    ...input,
    managedSettingsPath: managedSettingsPathFor(platform),
    repoRoot: REGENT_ROOT,
    piExtension: PI_ADAPTER_EXTENSION,
  } satisfies DoctorHost;
});

// ---------------------------------------------------------------------------------------------
// Versions

/** The first `x.y.z` in a CLI's output, as t3code's `parseGenericCliVersion`. */
const parseVersion = (output: string): string | undefined =>
  /\bv?(\d+\.\d+\.\d+)\b/.exec(output)?.[1];

/** Negative when `a` is older. Compares `major.minor.patch`; a missing part counts as 0. */
const compareVersions = (a: string, b: string): number => {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (partsA[index] ?? 0) - (partsB[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

// ---------------------------------------------------------------------------------------------
// Running a command

type CommandRun =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "TimedOut" }
  | { readonly _tag: "Failed"; readonly detail: string }
  | { readonly _tag: "Ran"; readonly code: number; readonly output: string };

/** Looks `name` up on the host's PATH, so a missing command reads as missing, not as a spawn error. */
const findOnPath = (name: string, env: DoctorHost["env"]): string | undefined => {
  for (const directory of (env.PATH ?? "").split(NodePath.delimiter)) {
    if (directory === "") continue;
    const candidate = NodePath.join(directory, name);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      if (NodeFS.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
};

const runCommand = (
  host: DoctorHost,
  name: string,
  args: ReadonlyArray<string>,
): Effect.Effect<CommandRun> => {
  const path = findOnPath(name, host.env);
  if (path === undefined) return Effect.succeed({ _tag: "Missing" });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(host.env)) if (value !== undefined) env[key] = value;
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(path, args, {
        env,
        extendEnv: false,
        stdin: "ignore",
        forceKillAfter: Duration.seconds(1),
      }),
    );
    const [output, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.all)), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { _tag: "Ran", code: Number(code), output } satisfies CommandRun;
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(COMMAND_TIMEOUT),
    Effect.map(Option.getOrElse((): CommandRun => ({ _tag: "TimedOut" }))),
    Effect.catch((error) => Effect.succeed<CommandRun>({ _tag: "Failed", detail: error.message })),
    Effect.provide(NodeServices.layer),
  );
};

const firstLine = (output: string) => output.trim().split("\n")[0] ?? "";

const describeRunFailure = (name: string, run: Exclude<CommandRun, { _tag: "Missing" }>) => {
  switch (run._tag) {
    case "TimedOut":
      return `\`${name}\` did not answer within ${Duration.format(COMMAND_TIMEOUT)}.`;
    case "Failed":
      return `\`${name}\` could not be run: ${run.detail}`;
    case "Ran":
      return run.code === 0
        ? `\`${name}\` printed no version: ${firstLine(run.output)}`
        : `\`${name}\` exited with code ${run.code}: ${firstLine(run.output)}`;
  }
};

// ---------------------------------------------------------------------------------------------
// Reading files

type JsonFile =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Invalid"; readonly detail: string }
  | { readonly _tag: "Read"; readonly value: unknown };

const readJson = (path: string): JsonFile => {
  let text: string;
  try {
    text = NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { _tag: "Absent" }
      : { _tag: "Invalid", detail: String(error) };
  }
  try {
    return { _tag: "Read", value: JSON.parse(text) };
  } catch (error) {
    return { _tag: "Invalid", detail: String(error) };
  }
};

const readText = (path: string): string | undefined => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const realPath = (path: string): string => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return NodePath.resolve(path);
  }
};

/** Every file under `dir`, as paths relative to it. */
const listFiles = (dir: string): Array<string> => {
  const files: Array<string> = [];
  const walk = (relative: string) => {
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(NodePath.join(dir, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = NodePath.join(relative, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk("");
  return files.toSorted();
};

// ---------------------------------------------------------------------------------------------
// Claude Code's own files

interface ClaudeFiles {
  readonly configDir: string;
  /** `~/.claude.json`, which holds the trust records. */
  readonly stateFile: string;
}

/** Where Claude Code keeps its files: `CLAUDE_CONFIG_DIR`, else `~/.claude` and `~/.claude.json`. */
const claudeFiles = (host: DoctorHost): ClaudeFiles => {
  const configured = host.env.CLAUDE_CONFIG_DIR;
  return configured === undefined || configured === ""
    ? {
        configDir: NodePath.join(host.home, ".claude"),
        stateFile: NodePath.join(host.home, ".claude.json"),
      }
    : { configDir: configured, stateFile: NodePath.join(configured, ".claude.json") };
};

interface Marketplace {
  readonly name: string;
  /** Where Claude keeps the marketplace: for a local directory, that directory itself. */
  readonly path: string;
  /** Added from a local directory, whose plugins Claude reads in place rather than copying. */
  readonly local: boolean;
  /** The plugin's folder in the marketplace, from the plugin's `source` in its manifest. */
  readonly pluginSource: string | undefined;
}

/** The regent marketplace Claude knows, preferring one added from this checkout. */
const findMarketplace = (host: DoctorHost, claude: ClaudeFiles): Marketplace | undefined => {
  const known = readJson(NodePath.join(claude.configDir, "plugins", "known_marketplaces.json"));
  if (known._tag !== "Read" || !isRecord(known.value)) return undefined;
  const repo = realPath(host.repoRoot);
  const candidates: Array<Marketplace> = [];
  for (const [name, entry] of Object.entries(known.value)) {
    if (!isRecord(entry) || typeof entry.installLocation !== "string") continue;
    const manifest = readJson(
      NodePath.join(entry.installLocation, ".claude-plugin", "marketplace.json"),
    );
    if (manifest._tag !== "Read" || !isRecord(manifest.value)) continue;
    const plugins = Array.isArray(manifest.value.plugins) ? manifest.value.plugins : [];
    const plugin = plugins.find((candidate) => isRecord(candidate) && candidate.name === PLUGIN);
    if (!isRecord(plugin)) continue;
    candidates.push({
      name,
      path: entry.installLocation,
      local: isRecord(entry.source) && entry.source.source === "directory",
      pluginSource:
        typeof plugin.source === "string"
          ? NodePath.resolve(entry.installLocation, plugin.source)
          : undefined,
    });
  }
  return candidates.find((candidate) => realPath(candidate.path) === repo) ?? candidates[0];
};

interface InstalledPlugin {
  readonly key: string;
  readonly marketplace: string;
  readonly installPath: string;
  readonly gitCommitSha: string | undefined;
}

const findInstalledPlugin = (claude: ClaudeFiles, marketplace: string) => {
  const key = `${PLUGIN}@${marketplace}`;
  const installed = readJson(NodePath.join(claude.configDir, "plugins", "installed_plugins.json"));
  if (installed._tag !== "Read" || !isRecord(installed.value)) return undefined;
  const plugins = installed.value.plugins;
  if (!isRecord(plugins) || !Array.isArray(plugins[key])) return undefined;
  const entry = (plugins[key] as ReadonlyArray<unknown>).find(
    (candidate) => isRecord(candidate) && candidate.scope === "user",
  );
  if (!isRecord(entry) || typeof entry.installPath !== "string") return undefined;
  return {
    key,
    marketplace,
    installPath: entry.installPath,
    gitCommitSha: typeof entry.gitCommitSha === "string" ? entry.gitCommitSha : undefined,
  } satisfies InstalledPlugin;
};

const pluginEnabled = (claude: ClaudeFiles, key: string): boolean => {
  const settings = readJson(NodePath.join(claude.configDir, "settings.json"));
  return (
    settings._tag === "Read" &&
    isRecord(settings.value) &&
    isRecord(settings.value.enabledPlugins) &&
    settings.value.enabledPlugins[key] === true
  );
};

// ---------------------------------------------------------------------------------------------
// Checks

const nodeCheck = (host: DoctorHost): Check =>
  compareVersions(host.nodeVersion, MIN_NODE_VERSION) >= 0
    ? { id: "node", status: "ok", summary: `Node ${host.nodeVersion}.` }
    : {
        id: "node",
        status: "fail",
        summary: `Node ${host.nodeVersion} is older than ${MIN_NODE_VERSION}, which regent needs to run TypeScript directly.`,
        fix: `Install Node ${MIN_NODE_VERSION} or later, for example \`nvm install 24\`.`,
      };

/** A Harness CLI's version, or the check that fails because it has none. */
const probeVersion = Effect.fn("doctor.probeVersion")(function* (
  host: DoctorHost,
  id: string,
  missing: { readonly summary: string; readonly fix: string },
) {
  const run = yield* runCommand(host, id, ["--version"]);
  if (run._tag === "Missing") return { id, status: "fail", ...missing } satisfies Check;
  const version = run._tag === "Ran" && run.code === 0 ? parseVersion(run.output) : undefined;
  if (version !== undefined) return version;
  return {
    id,
    status: "fail",
    summary: describeRunFailure(`${id} --version`, run),
    fix: `Run \`${id} --version\` to see what is wrong, and reinstall it if it does not start.`,
  } satisfies Check;
});

const claudeCheck = Effect.fn("doctor.claudeCheck")(function* (host: DoctorHost) {
  const version = yield* probeVersion(host, "claude", {
    summary: "Claude Code (`claude`) is not on PATH, so Claude Threads cannot run.",
    fix: "Install Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`.",
  });
  if (typeof version !== "string") return version;
  return { id: "claude", status: "ok", summary: `Claude Code ${version}.` } satisfies Check;
});

const piCheck = Effect.fn("doctor.piCheck")(function* (host: DoctorHost) {
  const version = yield* probeVersion(host, "pi", {
    summary: "pi (`pi`) is not on PATH, so pi Threads cannot run.",
    fix: `Install pi ${MIN_PI_VERSION} or later and put it on PATH.`,
  });
  if (typeof version !== "string") return version;
  if (compareVersions(version, MIN_PI_VERSION) < 0) {
    return {
      id: "pi",
      status: "fail",
      summary: `pi ${version} is older than ${MIN_PI_VERSION}, which steer and interrupt need (\`clear_queue\`).`,
      fix: `Update pi to ${MIN_PI_VERSION} or later.`,
    } satisfies Check;
  }
  return { id: "pi", status: "ok", summary: `pi ${version}.` } satisfies Check;
});

/**
 * The pi Driver loads the extension from this checkout with `-e` (`src/pi/PiDriver.ts`), so it
 * always has this build's protocol. Unlike the Claude plugin, there is no installed copy that
 * could drift, and existence is the whole check.
 */
const piExtensionCheck = (host: DoctorHost): Check =>
  NodeFS.existsSync(host.piExtension)
    ? { id: "pi-extension", status: "ok", summary: `pi extension at ${host.piExtension}.` }
    : {
        id: "pi-extension",
        status: "fail",
        summary: `The pi extension is missing from ${host.piExtension}, so pi Threads get no Adapter.`,
        fix: `Restore it from git: \`git -C ${JSON.stringify(host.repoRoot)} checkout -- ${JSON.stringify(NodePath.relative(host.repoRoot, host.piExtension))}\`.`,
      };

const rexCheck = Effect.fn("doctor.rexCheck")(function* (host: DoctorHost) {
  const run = yield* runCommand(host, "rex", ["version"]);
  if (run._tag === "Missing") {
    return {
      id: "rex",
      status: "fail",
      summary:
        "Rex (`rex`) is not on PATH. Claude Threads are born in a hidden Rex session, and Attach opens a Rex tab.",
      fix: "Install Rex and put its `rex` command on PATH.",
    } satisfies Check;
  }
  if (run._tag !== "Ran" || run.code !== 0) {
    return {
      id: "rex",
      status: "fail",
      summary: describeRunFailure("rex version", run),
      fix: "Run `rex version` to see what is wrong.",
    } satisfies Check;
  }
  const version = /^rex\s+(\S+)/m.exec(run.output)?.[1] ?? run.output.trim().split("\n")[0];
  // `--autostart=false`: doctor reports a stopped server; it does not start one.
  const server = yield* runCommand(host, "rex", ["ls", "-q", "--autostart=false"]);
  if (server._tag !== "Ran" || server.code !== 0) {
    return {
      id: "rex",
      status: "warn",
      summary: `Rex ${version} is installed, but its server is not reachable (${server._tag === "Missing" ? "rex is missing" : describeRunFailure("rex ls", server)}). Born-TUI Claude Threads fall back to Headless, and Attach fails, until it runs.`,
      fix: "Open the Rex app, or run `rex ls` to start its server.",
    } satisfies Check;
  }
  return {
    id: "rex",
    status: "ok",
    summary: `Rex ${version}, server reachable.`,
  } satisfies Check;
});

const updateFix = (marketplace: string) =>
  `claude plugin marketplace update ${marketplace} && claude plugin update ${PLUGIN}@${marketplace}`;

/** Points Claude's regent marketplace at this checkout. */
const addThisCheckoutFix = (host: DoctorHost, marketplace: string) =>
  `claude plugin marketplace remove ${marketplace} && claude plugin marketplace add ${JSON.stringify(host.repoRoot)} && claude plugin install ${PLUGIN}@${PLUGIN}`;

/** The folder Claude runs the plugin from, and the command that brings it up to date. */
interface PluginFolder {
  readonly dir: string;
  readonly marketplace: Marketplace;
  readonly installed: InstalledPlugin;
  readonly fix: string;
}

/** The install of the plugin that carries the Adapter, its protocol, and the channel entry it runs. */
const claudePluginChecks = (
  host: DoctorHost,
): { readonly checks: ReadonlyArray<Check>; readonly marketplace: string } => {
  const claude = claudeFiles(host);
  const marketplace = findMarketplace(host, claude);
  if (marketplace === undefined) {
    return {
      marketplace: PLUGIN,
      checks: [
        {
          id: "claude-plugin",
          status: "fail",
          summary:
            "regent's Claude plugin, which carries the Adapter, is not installed: Claude knows no marketplace that lists it. Attached and born-TUI Claude sessions get no channel or hooks.",
          fix: `claude plugin marketplace add ${JSON.stringify(host.repoRoot)} && claude plugin install ${PLUGIN}@${PLUGIN}`,
        },
      ],
    };
  }
  const installed = findInstalledPlugin(claude, marketplace.name);
  const key = `${PLUGIN}@${marketplace.name}`;
  const fail = (summary: string, fix: string) => ({
    marketplace: marketplace.name,
    checks: [{ id: "claude-plugin", status: "fail", summary, fix } satisfies Check],
  });
  if (installed === undefined) {
    return fail(
      `The marketplace ${marketplace.name} (${marketplace.path}) is added, but ${key} is not installed at user scope.`,
      `claude plugin install ${key}`,
    );
  }
  if (!pluginEnabled(claude, key)) {
    return fail(`${key} is installed but not enabled.`, `claude plugin enable ${key}`);
  }
  // Claude reads a local directory marketplace's plugin in place. Its cache entry in
  // installed_plugins.json is then stale bookkeeping, so only a copied plugin runs from it.
  const folder: PluginFolder = {
    dir:
      marketplace.local && marketplace.pluginSource !== undefined
        ? marketplace.pluginSource
        : installed.installPath,
    marketplace,
    installed,
    fix: marketplace.local
      ? addThisCheckoutFix(host, marketplace.name)
      : updateFix(marketplace.name),
  };
  return {
    marketplace: marketplace.name,
    checks: [
      {
        id: "claude-plugin",
        status: "ok",
        summary: `${key} enabled, read from ${folder.dir}.`,
      },
      adapterCheck(host, folder),
      channelEntryCheck(host, folder),
    ],
  };
};

const HOOK_PROTOCOL = /^my \$PROTOCOL = (\d+);$/m;

/**
 * The plugin Claude runs must speak the Daemon's protocol, or the Daemon refuses its hooks. A
 * local plugin should be this checkout's, and a copied one should match its marketplace.
 */
const adapterCheck = (host: DoctorHost, folder: PluginFolder): Check => {
  const { dir, marketplace, installed, fix } = folder;
  const hook = readText(NodePath.join(dir, "hooks", "regent-hook.pl"));
  const protocol = hook === undefined ? undefined : HOOK_PROTOCOL.exec(hook)?.[1];
  if (protocol === undefined) {
    return {
      id: "adapter",
      status: "fail",
      summary: `The plugin at ${dir} has no readable hook, so Claude sessions report no turns.`,
      fix,
    };
  }
  if (Number(protocol) !== PROTOCOL_VERSION) {
    return {
      id: "adapter",
      status: "fail",
      summary: `The plugin at ${dir} speaks protocol ${protocol}, but this regent speaks ${PROTOCOL_VERSION}: the Daemon refuses its hooks.`,
      fix: marketplace.local
        ? `Update that checkout (\`git -C ${JSON.stringify(marketplace.path)} pull\`), or point Claude at this one: ${fix}`
        : fix,
    };
  }
  if (marketplace.local) {
    const own = NodePath.join(host.repoRoot, "plugins", PLUGIN);
    if (realPath(dir) !== realPath(own)) {
      return {
        id: "adapter",
        status: "warn",
        summary: `Claude reads regent's plugin from ${dir}, not from this checkout's ${own}, so attached sessions run that checkout's hooks and channel launcher.`,
        fix,
      };
    }
    return {
      id: "adapter",
      status: "ok",
      summary: `Plugin protocol ${protocol}, from this checkout (build ${describeBuild(BUILD_VERSION)}).`,
    };
  }
  const source = marketplace.pluginSource ?? NodePath.join(marketplace.path, "plugins", PLUGIN);
  const differing = [...new Set([...listFiles(source), ...listFiles(dir)])].filter(
    (file) => readText(NodePath.join(source, file)) !== readText(NodePath.join(dir, file)),
  );
  if (differing.length > 0) {
    const from =
      installed.gitCommitSha === undefined
        ? ""
        : ` (installed from commit ${installed.gitCommitSha.slice(0, 7)})`;
    return {
      id: "adapter",
      status: "warn",
      summary: `The installed plugin copy${from} is out of date with ${source}: ${differing.join(", ")} differ.`,
      fix,
    };
  }
  return {
    id: "adapter",
    status: "ok",
    summary: `Plugin protocol ${protocol}, matching ${source}.`,
  };
};

/**
 * The channel server command in the plugin's `.mcp.json` must point at files that exist, after
 * Claude's substitutions: `${CLAUDE_PLUGIN_ROOT}` is the folder Claude runs the plugin from.
 * The launcher it names then runs the channel server from `REGENT_ROOT`, which regent sets to
 * this checkout.
 */
const channelEntryCheck = (host: DoctorHost, folder: PluginFolder): Check => {
  const mcpPath = NodePath.join(folder.dir, ".mcp.json");
  const mcp = readJson(mcpPath);
  const { fix } = folder;
  const servers = mcp._tag === "Read" && isRecord(mcp.value) ? mcp.value.mcpServers : undefined;
  const server = isRecord(servers) ? servers[PLUGIN] : undefined;
  if (!isRecord(server)) {
    return {
      id: "channel",
      status: "fail",
      summary: `The plugin has no \`${PLUGIN}\` channel server in ${mcpPath}, so Attached Claude Threads get no Messages.`,
      fix,
    };
  }
  const variables: Record<string, string | undefined> = {
    ...host.env,
    CLAUDE_PLUGIN_ROOT: folder.dir,
    REGENT_ROOT: host.repoRoot,
  };
  const expand = (value: string) =>
    value.replaceAll(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
      (_, name: string, fallback: string | undefined) => variables[name] || (fallback ?? ""),
    );
  const args = Array.isArray(server.args)
    ? server.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  const command = typeof server.command === "string" ? expand(server.command) : "";
  if (
    command !== "" &&
    !NodePath.isAbsolute(command) &&
    findOnPath(command, host.env) === undefined
  ) {
    return {
      id: "channel",
      status: "fail",
      summary: `The channel server runs \`${command}\`, which is not on PATH, so Attached Claude Threads get no Messages.`,
      fix: `Install ${command} and put it on PATH.`,
    };
  }
  const channelServer = NodePath.join(host.repoRoot, "src", "adapters", "claude", "main.ts");
  const missing = [
    ...[command, ...args]
      .map(expand)
      .filter((value) => NodePath.isAbsolute(value))
      .map((value) => NodePath.normalize(value)),
    channelServer,
  ].filter((path) => !NodeFS.existsSync(path));
  if (missing.length > 0) {
    return {
      id: "channel",
      status: "fail",
      summary: `The channel server needs ${missing.join(", ")}, which does not exist, so Attached Claude Threads get no Messages.`,
      fix,
    };
  }
  return { id: "channel", status: "ok", summary: `Channel server entry in ${mcpPath} resolves.` };
};

/**
 * Claude Code loads a plugin's channel only when managed settings enable channels and allow
 * the plugin. Only an administrator can write that file, so doctor prints the command.
 */
const allowlistCheck = (host: DoctorHost, marketplace: string): Check => {
  const path = host.managedSettingsPath;
  const file = readJson(path);
  const wanted = { marketplace, plugin: PLUGIN };
  if (file._tag === "Invalid") {
    return {
      id: "channel-allowlist",
      status: "fail",
      summary: `${path} is not valid JSON (${file.detail}), so Claude may ignore it.`,
      fix: `Fix the JSON in ${path} by hand (it needs sudo), keeping "channelsEnabled": true and ${JSON.stringify(wanted)} in "allowedChannelPlugins".`,
    };
  }
  const current = file._tag === "Read" && isRecord(file.value) ? file.value : {};
  const allowed = Array.isArray(current.allowedChannelPlugins) ? current.allowedChannelPlugins : [];
  const listed = allowed.some(
    (entry) => isRecord(entry) && entry.marketplace === marketplace && entry.plugin === PLUGIN,
  );
  if (current.channelsEnabled === true && listed) {
    return {
      id: "channel-allowlist",
      status: "ok",
      summary: `Managed settings allow the ${PLUGIN}@${marketplace} channel.`,
    };
  }
  const missing = [
    ...(current.channelsEnabled === true ? [] : ['"channelsEnabled": true']),
    ...(listed ? [] : [`${JSON.stringify(wanted)} in "allowedChannelPlugins"`]),
  ].join(" and ");
  const merged = {
    ...current,
    channelsEnabled: true,
    allowedChannelPlugins: listed ? allowed : [...allowed, wanted],
  };
  return {
    id: "channel-allowlist",
    status: "fail",
    summary: `${file._tag === "Absent" ? `${path} does not exist` : `${path} lacks ${missing}`}, so Claude Code refuses regent's channel and Attached Claude Threads get no Messages.`,
    fix: [
      `sudo mkdir -p ${JSON.stringify(NodePath.dirname(path))}`,
      `sudo tee ${JSON.stringify(path)} >/dev/null <<'EOF'`,
      JSON.stringify(merged, null, 2),
      "EOF",
    ].join("\n"),
  };
};

const checkLogFix = (host: DoctorHost) =>
  `Check ${statePaths(host.stateDir).log}, then \`regent daemon stop\`.`;

/** Reads the Daemon's handshake without starting one: doctor diagnoses, it does not launch. */
const daemonCheck = Effect.fn("doctor.daemonCheck")(function* (host: DoctorHost) {
  const socket = statePaths(host.stateDir).socket;
  const welcome = yield* Connection.connect(socket, { client: "cli" }).pipe(
    Effect.map((connection) => connection.welcome),
    Effect.scoped,
    Effect.timeoutOption(DAEMON_TIMEOUT),
    Effect.result,
  );
  if (welcome._tag === "Failure") {
    const error = welcome.failure;
    switch (error._tag) {
      case "DaemonUnreachable":
        return error.reason === "other"
          ? ({
              id: "daemon",
              status: "fail",
              summary: `The Daemon socket ${socket} cannot be reached (${error.detail}).`,
              fix: `Check the permissions on ${host.stateDir}, or set REGENT_STATE_DIR to a directory you own.`,
            } satisfies Check)
          : ({
              id: "daemon",
              status: "ok",
              summary: `No Daemon is running on ${socket}; the next regent command starts one.`,
            } satisfies Check);
      case "SocketPathTooLong":
        return {
          id: "daemon",
          status: "fail",
          summary: error.message,
          fix: "Set REGENT_STATE_DIR to a shorter directory.",
        } satisfies Check;
      case "HandshakeRejected":
        return {
          id: "daemon",
          status: "fail",
          summary: `The Daemon on ${socket} refused this CLI: ${error.message}`,
          fix: "regent daemon stop",
        } satisfies Check;
      case "ConnectionLost":
        return {
          id: "daemon",
          status: "fail",
          summary: `The Daemon on ${socket} closed the connection before its handshake.`,
          fix: checkLogFix(host),
        } satisfies Check;
    }
  }
  if (Option.isNone(welcome.success)) {
    return {
      id: "daemon",
      status: "fail",
      summary: `The Daemon on ${socket} did not answer within ${Duration.format(DAEMON_TIMEOUT)}.`,
      fix: checkLogFix(host),
    } satisfies Check;
  }
  const daemon = welcome.success.value;
  const running = `Daemon pid ${daemon.pid} on ${socket}, protocol ${daemon.protocol}, build ${describeBuild(daemon.build)}`;
  const order = compareBuilds(daemon.build, BUILD_VERSION);
  if (order < 0) {
    return {
      id: "daemon",
      status: "warn",
      summary: `${running}, older than this CLI's ${describeBuild(BUILD_VERSION)}. The next regent command restarts it once it is idle.`,
      fix: "regent daemon stop",
    } satisfies Check;
  }
  if (order > 0) {
    return {
      id: "daemon",
      status: "warn",
      summary: `${running}, newer than this CLI's ${describeBuild(BUILD_VERSION)}.`,
      fix: "Run regent from the Daemon's checkout, or update this one.",
    } satisfies Check;
  }
  return { id: "daemon", status: "ok", summary: `${running}.` } satisfies Check;
});

/**
 * Folders Claude trusts: `projects[<path>].hasTrustDialogAccepted` in `~/.claude.json`. Trust is
 * inherited, so a folder under a trusted one is trusted. Read only: regent never writes them.
 */
const trustedFolders = (host: DoctorHost): ReadonlyArray<string> => {
  const state = readJson(claudeFiles(host).stateFile);
  if (state._tag !== "Read" || !isRecord(state.value) || !isRecord(state.value.projects)) {
    return [];
  }
  return Object.entries(state.value.projects)
    .filter(([, entry]) => isRecord(entry) && entry.hasTrustDialogAccepted === true)
    .map(([path]) => realPath(path));
};

const isWithin = (folder: string, path: string) => {
  const relative = NodePath.relative(folder, path);
  return (
    relative === "" ||
    (!relative.startsWith(`..${NodePath.sep}`) &&
      relative !== ".." &&
      !NodePath.isAbsolute(relative))
  );
};

const trustChecks = (host: DoctorHost): ReadonlyArray<Check> => {
  const config = Config.load(host.configDir);
  const trusted = trustedFolders(host);
  return config.projects.map((project): Check => {
    const root = realPath(project.root);
    return trusted.some((folder) => isWithin(folder, root))
      ? {
          id: "claude-trust",
          project: project.name,
          status: "ok",
          summary: `Project ${project.name}: Claude trusts ${project.root}.`,
        }
      : {
          id: "claude-trust",
          project: project.name,
          status: "warn",
          summary: `Project ${project.name}: ${project.root} is outside every folder Claude trusts, so its Claude Threads are born Headless instead of in a TUI.`,
          fix: `Run \`claude\` once in ${project.root} (or a folder above it) and accept the trust dialog.`,
        };
  });
};

/** Runs every check. Never fails: each problem is a check in the report. */
export const runDoctor = Effect.fn("doctor.runDoctor")(function* (host: DoctorHost) {
  const [claude, pi, rex, daemon] = yield* Effect.all(
    [claudeCheck(host), piCheck(host), rexCheck(host), daemonCheck(host)],
    { concurrency: "unbounded" },
  );
  const plugin = claudePluginChecks(host);
  const checks: ReadonlyArray<Check> = [
    nodeCheck(host),
    claude,
    ...plugin.checks,
    allowlistCheck(host, plugin.marketplace),
    pi,
    piExtensionCheck(host),
    rex,
    daemon,
    ...trustChecks(host),
  ];
  return { ok: checks.every((check) => check.status !== "fail"), checks } satisfies Report;
});
