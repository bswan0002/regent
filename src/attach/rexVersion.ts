/**
 * The oldest Rex regent works with (#755). regent scopes `rex` commands to a block by passing the
 * block's ID where a session goes (`rex block ls -s <block>`). Rex 0.1.0-preview.22 refused that
 * ("is a block ID, not a session"), so every attach watch read the TUI's open block as closed and
 * closed it. `regent doctor` and attach both check these floors, and say how to upgrade.
 *
 * Both floors are 0.1.0-preview.25, the oldest Rex seen resolving a block ID as a session target:
 * the live suite passed on its server and on the `rex` CLI its server bundle ships, which is the
 * one a Rex pane's `REX_BIN_DIR` names and a daemon with no `rex` on PATH runs. No changelog pins
 * an earlier one. A server keeps the version it started with until it restarts, so a server older
 * than the app is common.
 */
import * as Schema from "effect/Schema";
import { compareVersions } from "../version.ts";

const REX_MIN_CLI = "0.1.0-preview.25";
const REX_MIN_SERVER = "0.1.0-preview.25";

export const REX_UPGRADE_FIX = `Upgrade Rex (the app and its server) to 1.0.0 or later. A Rex server runs the version it started with: once the app is upgraded, restart the server (\`rex server stop\`, then open the Rex app).`;

/** The version `rex version` prints on its first line, `rex 1.0.1`. */
export const rexCliVersion = (output: string): string | undefined =>
  /^rex\s+(\S+)/m.exec(output)?.[1];

const decodeServerStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ rex_version: Schema.String })),
);

/** The server's version from `rex server status --json`. */
export const rexServerVersion = (json: string): string | undefined => {
  const status = decodeServerStatus(json);
  return status._tag === "Some" ? status.value.rex_version : undefined;
};

/**
 * Negative when `a` is older. Rex's versions are `x.y.z` with an optional prerelease, such as
 * `0.1.0-preview.25`: a prerelease sorts before its release, and two prereleases by their last
 * number.
 */
const compareRexVersions = (a: string, b: string): number => {
  const [coreA = "", preA] = splitPrerelease(a);
  const [coreB = "", preB] = splitPrerelease(b);
  const core = compareVersions(coreA, coreB);
  if (core !== 0) return core;
  if (preA === undefined || preB === undefined) {
    return preA === preB ? 0 : preA === undefined ? 1 : -1;
  }
  const numberA = Number(/(\d+)$/.exec(preA)?.[1] ?? Number.NaN);
  const numberB = Number(/(\d+)$/.exec(preB)?.[1] ?? Number.NaN);
  if (!Number.isNaN(numberA) && !Number.isNaN(numberB)) return numberA - numberB;
  return preA < preB ? -1 : preA > preB ? 1 : 0;
};

const splitPrerelease = (version: string): [string, string | undefined] => {
  const bare = version.replace(/^v/, "");
  const dash = bare.indexOf("-");
  return dash === -1 ? [bare, undefined] : [bare.slice(0, dash), bare.slice(dash + 1)];
};

/**
 * Why this Rex is too old for regent, or undefined when it is not. A version Rex did not report
 * is not judged.
 */
export const rexTooOld = (versions: {
  readonly cli?: string | undefined;
  readonly server?: string | undefined;
}): string | undefined => {
  const old = [
    versions.cli !== undefined && compareRexVersions(versions.cli, REX_MIN_CLI) < 0
      ? `the rex CLI is ${versions.cli}, older than ${REX_MIN_CLI}`
      : undefined,
    versions.server !== undefined && compareRexVersions(versions.server, REX_MIN_SERVER) < 0
      ? `the Rex server is ${versions.server}, older than ${REX_MIN_SERVER}`
      : undefined,
  ].filter((part) => part !== undefined);
  return old.length === 0
    ? undefined
    : `Rex is too old for regent: ${old.join(", and ")}. It cannot scope a command to a block, so an attach's watch could not tell whether the TUI's block is open.`;
};
