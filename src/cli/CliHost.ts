/**
 * What the CLI takes from its host: the environment, the cwd, the state directory, and how to
 * start a Daemon there. `bin/regent.ts` fills it from the real process; tests fill it from a
 * world's in-process Daemon, so a command runs without spawning regent (#294). The console is
 * Effect's `Console`. Prior art: t3code's CLI tests run `Command.runWith` with a test console
 * (`apps/server/src/cli/doctor.test.ts`).
 */
import * as Context from "effect/Context";
import type { ConnectOptions } from "../client/Connection.ts";
import { connectOrStart, type DaemonLauncher } from "../client/ensureDaemon.ts";
import { defaultStateDir, type StatePaths, statePaths } from "../paths.ts";
import { benOnly, cliConnectOptions, refuseUnless, type ShellEnv } from "./shellIdentity.ts";

export interface CliHostShape {
  readonly env: ShellEnv;
  readonly cwd: string;
  /** The Daemon's state directory, from the environment as `defaultStateDir` reads it. */
  readonly paths: StatePaths;
  /** Starts a Daemon when a command finds none running, and stops one `restart` replaces. */
  readonly launcher: DaemonLauncher;
}

export class CliHost extends Context.Service<CliHost, CliHostShape>()("regent/cli/CliHost") {}

export const make = (host: {
  readonly env: ShellEnv;
  readonly cwd: string;
  readonly launcher: DaemonLauncher;
}): CliHostShape => ({
  ...host,
  paths: statePaths(defaultStateDir(host.env)),
});

/**
 * Connects to the host's Daemon, starting it if none runs. A Hook's connection only connects:
 * its Daemon must already run (`connectOrStart`).
 */
export const connect = (options: ConnectOptions) =>
  CliHost.use((host) => connectOrStart(host.paths, options, host.launcher));

/** Fails with `AgentShellRefused` outside Ben's own shell, saying only he can do `what`. */
export const requireBen = (what: string) =>
  CliHost.use(({ env }) => refuseUnless(benOnly(env, what)));

/** This shell's connection to the Daemon, as itself or its Hook, starting the Daemon if none runs. */
export const daemonClient = CliHost.use((host) =>
  connectOrStart(host.paths, cliConnectOptions(host.env), host.launcher),
);
