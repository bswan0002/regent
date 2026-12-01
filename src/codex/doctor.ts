/**
 * Codex's doctor checks (ADR-0012): the `codex` CLI and its version, and the Adapter's MCP
 * server the Codex Driver runs. As pi's (`../pi/doctor.ts`); t3code probes `codex --version` the
 * same way (`apps/server/src/provider/CodexProvider.ts`, commit 73c1866).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Checks that one file exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { type Check, type DoctorHost, probeVersion } from "../doctor/probe.ts";
import { compareVersions } from "../version.ts";

/**
 * The version the Codex spike ran (`docs/research/codex-spike-findings.md`): the app-server
 * methods the Driver uses, `thread/queue/*` and `thread/backgroundTerminals/*` among them.
 */
const MIN_CODEX_VERSION = "0.171.0";

/** The Adapter's MCP server, relative to the checkout. The Codex Driver runs it from there. */
export const CODEX_ADAPTER = "src/adapters/codex/main.ts";

const codexCheck = Effect.fn("doctor.codexCheck")(function* (host: DoctorHost) {
  const version = yield* probeVersion(host, "codex", {
    summary: "Codex (`codex`) is not on PATH, so Codex Threads cannot run.",
    fix: `Install the Codex CLI ${MIN_CODEX_VERSION} or later and put it on PATH.`,
  });
  if (typeof version !== "string") return version;
  if (compareVersions(version, MIN_CODEX_VERSION) < 0) {
    return {
      id: "codex",
      status: "fail",
      summary: `Codex ${version} is older than ${MIN_CODEX_VERSION}, which the Codex Driver needs (its queue and background-terminal methods).`,
      fix: `Update the Codex CLI to ${MIN_CODEX_VERSION} or later.`,
    } satisfies Check;
  }
  return { id: "codex", status: "ok", summary: `Codex ${version}.` } satisfies Check;
});

/** The Driver runs the Adapter from this checkout, so existence is the whole check. */
const codexAdapterCheck = (host: DoctorHost): Check => {
  const adapter = NodePath.join(host.repoRoot, CODEX_ADAPTER);
  return NodeFS.existsSync(adapter)
    ? { id: "codex-adapter", status: "ok", summary: `Codex Adapter at ${adapter}.` }
    : {
        id: "codex-adapter",
        status: "fail",
        summary: `The Codex Adapter is missing from ${adapter}, so Codex Threads get no regent tools.`,
        fix: `Restore it from git: \`git -C ${JSON.stringify(host.repoRoot)} checkout -- ${JSON.stringify(CODEX_ADAPTER)}\`.`,
      };
};

/** The CLI and its version, then the Adapter. */
export const codexChecks = Effect.fn("doctor.codexChecks")(function* (host: DoctorHost) {
  return [yield* codexCheck(host), codexAdapterCheck(host)];
});
