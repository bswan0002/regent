/**
 * Claude Code's doctor checks (#15): the CLI, regent's plugin and the adapter it carries, the
 * channel allowlist, and each project's folder trust. Moved out of `src/doctor/doctor.ts` so the
 * harness registry can carry them (ADR-0010); see that file for the prior art.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads Claude's files synchronously; none of them is large.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { describeBuild, orderBuilds, readBuild } from "../buildIdentity.ts";
import {
  type Check,
  type DoctorHost,
  adapterRoot,
  findOnPath,
  isRecord,
  listFiles,
  probeVersion,
  readJson,
  readText,
  realPath,
} from "../doctor/probe.ts";
import type { DoctorProject } from "../harness/HarnessDefinition.ts";
import { PROTOCOL_VERSION } from "../protocol.ts";
import { entryFile } from "../regentFiles.ts";

const PLUGIN = "regent";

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

/** The regent marketplace Claude knows, preferring one added from the adapters' root. */
const findMarketplace = (host: DoctorHost, claude: ClaudeFiles): Marketplace | undefined => {
  const known = readJson(NodePath.join(claude.configDir, "plugins", "known_marketplaces.json"));
  if (known._tag !== "Read" || !isRecord(known.value)) return undefined;
  const repo = realPath(adapterRoot(host));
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

const claudeCheck = Effect.fn("doctor.claudeCheck")(function* (host: DoctorHost) {
  const version = yield* probeVersion(host, "claude", {
    summary: "Claude Code (`claude`) is not on PATH, so Claude Threads cannot run.",
    fix: "Install Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`.",
  });
  if (typeof version !== "string") return version;
  return { id: "claude", status: "ok", summary: `Claude Code ${version}.` } satisfies Check;
});

const updateFix = (marketplace: string) =>
  `claude plugin marketplace update ${marketplace} && claude plugin update ${PLUGIN}@${marketplace}`;

/**
 * Points Claude's regent marketplace at the adapters' root: the daemon's checkout or install, or
 * the managed install's `current` link, which follows each upgrade.
 */
const addThisRegentFix = (host: DoctorHost, marketplace: string) =>
  `claude plugin marketplace remove ${marketplace} && claude plugin marketplace add ${JSON.stringify(adapterRoot(host))} && claude plugin install ${PLUGIN}@${PLUGIN}`;

/**
 * From a checkout, a local marketplace's lagging plugin is another checkout's, so updating it is
 * the first fix; from an install, `fix` alone, which names no git.
 */
const updateCheckoutFix = (host: DoctorHost, marketplace: Marketplace, fix: string) =>
  marketplace.local && host.layout === "checkout"
    ? `Update that checkout (\`git -C ${JSON.stringify(marketplace.path)} pull --ff-only\`, after committing any local changes that stop it), or point Claude at this one: ${fix}`
    : fix;

/** The folder Claude runs the plugin from, and the command that brings it up to date. */
interface PluginFolder {
  readonly dir: string;
  readonly marketplace: Marketplace;
  readonly installed: InstalledPlugin;
  /**
   * Claude should read this regent's own plugin: it reads a local marketplace in place, and an
   * install ships the plugin that matches it. Otherwise the copy should match its marketplace.
   */
  readonly readsOwn: boolean;
  readonly fix: string;
}

/** The install of the plugin that carries the adapter, its protocol, and the channel entry it runs. */
const claudePluginChecks = (
  host: DoctorHost,
): { readonly checks: ReadonlyArray<Check>; readonly marketplace: string } => {
  const claude = claudeFiles(host);
  const marketplace = findMarketplace(host, claude);
  if (marketplace === undefined) {
    const command = `claude plugin marketplace add ${JSON.stringify(adapterRoot(host))} && claude plugin install ${PLUGIN}@${PLUGIN}`;
    return {
      marketplace: PLUGIN,
      checks: [
        {
          id: "claude-plugin",
          status: "fail",
          summary:
            "Regent's Claude plugin, which carries the adapter, is not installed: Claude knows no marketplace that lists it. Attached Claude sessions get no channel or hooks.",
          fix: command,
          command,
        },
      ],
    };
  }
  const installed = findInstalledPlugin(claude, marketplace.name);
  const key = `${PLUGIN}@${marketplace.name}`;
  /** A failure whose fix is one shell command, which `regent init` runs. */
  const fail = (summary: string, command: string) => ({
    marketplace: marketplace.name,
    checks: [
      { id: "claude-plugin", status: "fail", summary, fix: command, command } satisfies Check,
    ],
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
  // Claude reads a local directory marketplace's plugin in place (checked on 2.1.336): its cache
  // copy is stale bookkeeping, and only a copied plugin runs from it. So a marketplace added from
  // an install's root follows each `npm i -g` of that install.
  const readsOwn = marketplace.local || host.layout === "package";
  const folder: PluginFolder = {
    dir:
      marketplace.local && marketplace.pluginSource !== undefined
        ? marketplace.pluginSource
        : installed.installPath,
    marketplace,
    installed,
    readsOwn,
    fix: readsOwn ? addThisRegentFix(host, marketplace.name) : updateFix(marketplace.name),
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

const differingFiles = (one: string, other: string): ReadonlyArray<string> =>
  [...new Set([...listFiles(one), ...listFiles(other)])].filter(
    (file) => readText(NodePath.join(one, file)) !== readText(NodePath.join(other, file)),
  );

/**
 * The plugin Claude runs must speak the daemon's protocol, or the daemon refuses its hooks, and
 * should be the one `PluginFolder.readsOwn` names.
 */
const adapterCheck = (host: DoctorHost, folder: PluginFolder): Check => {
  const { dir, marketplace, installed, readsOwn, fix } = folder;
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
      summary: `The plugin at ${dir} speaks protocol ${protocol}, but this Regent speaks ${PROTOCOL_VERSION}: the daemon refuses its hooks.`,
      fix: updateCheckoutFix(host, marketplace, fix),
    };
  }
  if (readsOwn) {
    const here =
      realPath(adapterRoot(host)) !== realPath(host.repoRoot)
        ? "the daemon's Regent"
        : host.layout === "checkout"
          ? "this checkout"
          : "this install";
    const own = NodePath.join(adapterRoot(host), "plugins", PLUGIN);
    const ownBuild =
      adapterRoot(host) === host.repoRoot ? host.build : readBuild(adapterRoot(host));
    if (realPath(dir) !== realPath(own)) {
      const differing = differingFiles(own, dir);
      const files = differing.length > 0 ? `, whose ${differing.join(", ")} differ` : "";
      const theirs = marketplace.local ? readBuild(marketplace.path) : undefined;
      if (theirs !== undefined && orderBuilds(theirs, ownBuild) === "older") {
        return {
          id: "adapter",
          status: "warn",
          summary: `Claude reads Regent's plugin from ${dir}, at build ${describeBuild(theirs)}, older than ${here}'s ${describeBuild(ownBuild)}, so attached sessions run its older hooks and channel launcher${files}.`,
          fix: updateCheckoutFix(host, marketplace, fix),
        };
      }
      return {
        id: "adapter",
        status: "warn",
        summary: `Claude reads Regent's plugin from ${dir}, not from ${here}'s ${own}, so attached sessions run the hooks and channel launcher there${files}.`,
        fix,
      };
    }
    return {
      id: "adapter",
      status: "ok",
      summary: `Plugin protocol ${protocol}, from ${here} (build ${describeBuild(ownBuild)}).`,
    };
  }
  const source = marketplace.pluginSource ?? NodePath.join(marketplace.path, "plugins", PLUGIN);
  const differing = differingFiles(source, dir);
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
 * The launcher it names then runs the channel server named by `REGENT_CHANNEL_SERVER`, which
 * regent sets to this regent's own.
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
      summary: `The plugin has no \`${PLUGIN}\` channel server in ${mcpPath}, so attached Claude Threads get no Messages.`,
      fix,
    };
  }
  const channelServer = entryFile("claudeChannel", adapterRoot(host));
  const variables: Record<string, string | undefined> = {
    ...host.env,
    CLAUDE_PLUGIN_ROOT: folder.dir,
    REGENT_CHANNEL_SERVER: channelServer,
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
      summary: `The channel server runs \`${command}\`, which is not on PATH, so attached Claude Threads get no Messages.`,
      fix: `Install ${command} and put it on PATH.`,
    };
  }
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
      summary: `The channel server needs ${missing.join(", ")}, which does not exist, so attached Claude Threads get no Messages.`,
      fix,
    };
  }
  return { id: "channel", status: "ok", summary: `Channel server entry in ${mcpPath} resolves.` };
};

/** Claude Code's managed settings file, where the channel allowlist lives. */
const managedSettingsPath = (host: DoctorHost): string =>
  NodePath.join(
    host.systemRoot,
    host.platform === "darwin"
      ? "Library/Application Support/ClaudeCode/managed-settings.json"
      : "etc/claude-code/managed-settings.json",
  );

/**
 * Claude Code loads a plugin's channel only when managed settings enable channels and allow
 * the plugin. Only an administrator can write that file, so doctor prints the command.
 */
const allowlistCheck = (host: DoctorHost, marketplace: string): Check => {
  const path = managedSettingsPath(host);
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
    summary: `${file._tag === "Absent" ? `${path} does not exist` : `${path} lacks ${missing}`}, so Claude Code refuses Regent's channel and attached Claude Threads get no Messages.`,
    fix: [
      `sudo mkdir -p ${JSON.stringify(NodePath.dirname(path))}`,
      `sudo tee ${JSON.stringify(path)} >/dev/null <<'EOF'`,
      JSON.stringify(merged, null, 2),
      "EOF",
    ].join("\n"),
  };
};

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

/** Whether Claude trusts each project's folder, or asks first in each TUI an attach opens there. */
export const claudeTrustChecks = (
  host: DoctorHost,
  projects: ReadonlyArray<DoctorProject>,
): ReadonlyArray<Check> => {
  const trusted = trustedFolders(host);
  return projects.map((project): Check => {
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
          summary: `Project ${project.name}: ${project.root} is outside every folder Claude trusts, so Claude asks you to trust it in the TUI of each Claude Thread you attach there.`,
          fix: `Run \`claude\` once in ${project.root} (or a folder above it) and accept the trust dialog.`,
        };
  });
};

/** The CLI, then the plugin that carries the adapter, then the channel allowlist. */
export const claudeChecks = Effect.fn("doctor.claudeChecks")(function* (host: DoctorHost) {
  const claude = yield* claudeCheck(host);
  const plugin = claudePluginChecks(host);
  return [claude, ...plugin.checks, allowlistCheck(host, plugin.marketplace)];
});
