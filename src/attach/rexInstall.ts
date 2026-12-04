/**
 * Where Rex's `rex` CLI is when it is not on PATH (#534). Rex puts its directory on PATH only in
 * its own panes (`REX_BIN_DIR`), and a login shell may not have it, so a daemon started from a Rex
 * action, or restarted by a CLI that one started, has no `rex`. The daemon then adds the first of
 * these directories that holds an executable `rex` to the end of its PATH, which its layouts,
 * the attached TUIs, and every Thread's launches copy. `regent doctor` reckons the same way when
 * no daemon reports its PATH.
 *
 * Prior art, t3code at commit 73c1866: `remoteDeviceEnvironment`
 * (`apps/server/src/device/sshDeviceScript.ts`) finds Java when `java` is not on PATH: its env
 * variable first, then the app's known install directories under `/Applications` and
 * `~/Applications`, keeping the first that holds an executable. Deviation: regent appends the
 * directory instead of prepending it, as it adds only `rex`, which nothing earlier on PATH has.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Paths and the home directory, synchronously, as `../doctor/probe.ts` reads PATH.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { findOnPath } from "../doctor/probe.ts";
import * as HostProcess from "../HostProcess.ts";

/** Where to look. Tests point `home` and `systemRoot` at a temporary directory. */
export interface RexSearch {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  /** Where system paths start: `/` on a real host. */
  readonly systemRoot: string;
  readonly platform: NodeJS.Platform;
}

/** This host's search, for `env`: its home, and the system root `/`. */
export const hostRexSearch = (env: RexSearch["env"], platform: NodeJS.Platform): RexSearch => ({
  env,
  home: env["HOME"] || NodeOS.homedir(),
  systemRoot: "/",
  platform,
});

/** The app bundle's helper that holds `rex`, under an `Applications` directory. */
const BUNDLE_BIN = ["Rex.app", "Contents", "Helpers", "Rex Server.rex", "Contents", "MacOS"];

/**
 * The directories that may hold `rex`, in the order they are tried: the one a Rex pane names
 * (`REX_BIN_DIR`); on macOS, the Rex server Rex keeps up to date, which `REX_BIN_DIR` names in its
 * panes; then the app bundle's own, in `/Applications` and `~/Applications`.
 */
const rexInstallDirectories = (search: RexSearch): ReadonlyArray<string> => {
  const named = search.env["REX_BIN_DIR"];
  return [
    ...(named === undefined || named === "" ? [] : [named]),
    ...(search.platform === "darwin"
      ? [
          NodePath.join(
            search.home,
            "Library",
            "Application Support",
            "com.superlogical.rex",
            "RexServer",
            "Versions",
            "Current",
            "Rex Server.app",
            "Contents",
            "MacOS",
          ),
          NodePath.join(search.systemRoot, "Applications", ...BUNDLE_BIN),
          NodePath.join(search.home, "Applications", ...BUNDLE_BIN),
        ]
      : []),
  ];
};

export type RexOnPath =
  /** `rex` is on PATH already, at `path`. */
  | { readonly _tag: "OnPath"; readonly path: string }
  /** `rex` is not on PATH, but is at `path`, in `directory`: `PATH` is the PATH with it appended. */
  | {
      readonly _tag: "Added";
      readonly path: string;
      readonly directory: string;
      readonly PATH: string;
    }
  /** `rex` is on PATH nowhere, and in none of `searched`. */
  | { readonly _tag: "Missing"; readonly searched: ReadonlyArray<string> };

/** Finds `rex` on PATH, else in Rex's install directories. */
export const findRex = (search: RexSearch): RexOnPath => {
  const onPath = findOnPath("rex", search.env);
  if (onPath !== undefined) return { _tag: "OnPath", path: onPath };
  const searched = rexInstallDirectories(search);
  for (const directory of searched) {
    if (findOnPath("rex", { PATH: directory }) === undefined) continue;
    const path = search.env["PATH"];
    return {
      _tag: "Added",
      path: NodePath.join(directory, "rex"),
      directory,
      PATH:
        path === undefined || path === "" ? directory : `${path}${NodePath.delimiter}${directory}`,
    };
  }
  return { _tag: "Missing", searched };
};

/**
 * The `rex` a CLI runs itself, as `regent tui` does for peek: the one on PATH, else the one in
 * Rex's install directories, as the daemon would find it, else `rex`, which fails naming it.
 */
export const rexCommand = (search: RexSearch): string => {
  const found = findRex(search);
  return found._tag === "Added" ? found.path : "rex";
};

/**
 * The daemon's start (#534): puts `rex`'s install directory on `env`'s PATH when `rex` is not on
 * it, after the login shell's PATH is in. The daemon log says what it found.
 */
export const putRexOnPath = Effect.fn("rexInstall.putRexOnPath")(function* (
  env: NodeJS.ProcessEnv,
) {
  const found = findRex(hostRexSearch(env, yield* HostProcess.Platform));
  switch (found._tag) {
    case "OnPath":
      return;
    case "Added":
      env["PATH"] = found.PATH;
      return yield* Effect.logInfo(`rex is not on PATH, so the daemon added ${found.directory}`);
    case "Missing":
      return yield* Effect.logWarning(
        `rex is not on PATH, nor in ${found.searched.join(", ")}, so no attach can open a Rex tab. Run \`regent doctor\`.`,
      );
  }
});
