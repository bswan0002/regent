/**
 * What the CLI takes from its host. `bin/regent.ts` fills it from the real process; tests fill it
 * from a world's in-process Daemon, so a command runs without spawning regent (#294), as t3code's
 * CLI tests run `Command.runWith` (`apps/server/src/cli/doctor.test.ts`).
 */
import * as Context from "effect/Context";
import { connectOrStart, type DaemonLauncher } from "../client/ensureDaemon.ts";
import { defaultStateDir, type StatePaths, statePaths } from "../paths.ts";
import { humanOnly, cliConnectOptions, refuseUnless, type ShellEnv } from "./shellIdentity.ts";

export interface CliHostShape {
  readonly env: ShellEnv;
  readonly cwd: string;
  /** The Daemon's state directory, from the environment as `defaultStateDir` reads it. */
  readonly paths: StatePaths;
  /** Starts a Daemon when a command finds none running, and stops one `restart` replaces. */
  readonly launcher: DaemonLauncher;
}

export class CliHost extends Context.Service<CliHost, CliHostShape>()("regent/cli/CliHost") {}

export const make = (host: Omit<CliHostShape, "paths">): CliHostShape => ({
  ...host,
  paths: statePaths(defaultStateDir(host.env)),
});

/** Fails with `AgentShellRefused` outside the user's own shell, saying only they can do `what`. */
export const requireHuman = (what: string) =>
  CliHost.use(({ env }) => refuseUnless(humanOnly(env, what)));

/**
 * This shell's connection to the Daemon, as itself or its Hook, starting the Daemon if none runs.
 * A Hook's only connects: its Daemon must already run (`connectOrStart`).
 */
export const daemonClient = CliHost.use((host) =>
  connectOrStart(host.paths, cliConnectOptions(host.env), host.launcher),
);
