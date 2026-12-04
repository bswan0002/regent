/**
 * What the CLI takes from its host. `bin/regent.ts` fills it from the real process; tests fill it
 * from a world's in-process daemon, so a command runs without spawning regent (#294), as t3code's
 * CLI tests run `Command.runWith` (`apps/server/src/cli/doctor.test.ts`).
 */
import * as Context from "effect/Context";
import { connectOrStart, type DaemonLauncher } from "../client/ensureDaemon.ts";
import { defaultStateDir, type StatePaths, statePaths } from "../paths.ts";
import { humanOnly, cliConnectOptions, refuseUnless, type ShellEnv } from "./shellIdentity.ts";

export interface CliHostShape {
  readonly env: ShellEnv;
  readonly cwd: string;
  /** The daemon's state directory, from the environment as `defaultStateDir` reads it. */
  readonly paths: StatePaths;
  /** Starts a daemon when a command finds none running, and stops one `restart` replaces. */
  readonly launcher: DaemonLauncher;
  /** Stdin and stdout are both a terminal, so a command may ask the user questions. */
  readonly interactive: boolean;
}

export class CliHost extends Context.Service<CliHost, CliHostShape>()("regent/cli/CliHost") {}

export const make = (
  host: Omit<CliHostShape, "paths" | "interactive"> & { readonly interactive?: boolean },
): CliHostShape => ({
  ...host,
  interactive: host.interactive ?? false,
  paths: statePaths(defaultStateDir(host.env)),
});

/** Fails with `AgentShellRefused` outside the user's own shell, saying only they can do `what`. */
export const requireHuman = (what: string) =>
  CliHost.use(({ env }) => refuseUnless(humanOnly(env, what)));

/**
 * This shell's connection to the daemon, as itself or its hook, starting the daemon if none runs.
 * A hook's only connects: its daemon must already run (`connectOrStart`).
 */
export const daemonClient = CliHost.use((host) =>
  connectOrStart(host.paths, cliConnectOptions(host.env), host.launcher),
);
