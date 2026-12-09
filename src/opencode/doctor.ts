/**
 * OpenCode's doctor checks (ADR-0022): the `opencode` CLI and its version, and the adapter's MCP
 * server the OpenCode driver runs. As Codex's (`../codex/doctor.ts`); t3code probes
 * `opencode --version` the same way (`packages/provider-opencode/src/server/versionProbe.ts`,
 * commit 73c1866).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Checks that one file exists.
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import {
  adapterRoot,
  type Check,
  type DoctorHost,
  probeVersion,
  restoreFix,
} from "../doctor/probe.ts";
import { entryFile } from "../regentFiles.ts";
import { compareVersions } from "../version.ts";

/**
 * The version regent's driver was built and run against: OpenCode 2's HTTP API with the session
 * inbox, per-session environment, and instructions entries.
 */
const MIN_OPENCODE_VERSION = "2.4.6";

const openCodeCheck = Effect.fn("doctor.openCodeCheck")(function* (host: DoctorHost) {
  const version = yield* probeVersion(host, "opencode", {
    summary: "OpenCode (`opencode`) is not on PATH, so OpenCode Threads cannot run.",
    fix: `Install OpenCode ${MIN_OPENCODE_VERSION} or later and put it on PATH.`,
  });
  if (typeof version !== "string") return version;
  if (compareVersions(version, MIN_OPENCODE_VERSION) < 0) {
    return {
      id: "opencode",
      status: "fail",
      summary: `OpenCode ${version} is older than ${MIN_OPENCODE_VERSION}, which the OpenCode driver needs (its v2 server API).`,
      fix: `Run \`opencode upgrade\` to get ${MIN_OPENCODE_VERSION} or later.`,
    } satisfies Check;
  }
  return { id: "opencode", status: "ok", summary: `OpenCode ${version}.` } satisfies Check;
});

/** The driver runs the adapter from the daemon's regent, so existence there is the whole check. */
const openCodeAdapterCheck = (host: DoctorHost): Check => {
  const adapter = entryFile("opencodeAdapter", adapterRoot(host));
  return NodeFS.existsSync(adapter)
    ? { id: "opencode-adapter", status: "ok", summary: `OpenCode adapter at ${adapter}.` }
    : {
        id: "opencode-adapter",
        status: "fail",
        summary: `The OpenCode adapter is missing from ${adapter}, so OpenCode Threads get no Regent tools.`,
        fix: restoreFix(host, "opencodeAdapter"),
      };
};

/** The CLI and its version, then the adapter. */
export const openCodeChecks = Effect.fn("doctor.openCodeChecks")(function* (host: DoctorHost) {
  return [yield* openCodeCheck(host), openCodeAdapterCheck(host)];
});
