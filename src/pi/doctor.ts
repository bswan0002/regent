/**
 * pi's doctor checks (#15): the CLI and its version, and the extension the pi Driver loads.
 * Moved out of `src/doctor/doctor.ts` so the Harness registry can carry them (ADR-0010).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Checks that one file exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { type Check, type DoctorHost, probeVersion } from "../doctor/probe.ts";
import { compareVersions } from "../version.ts";

/** The extension, relative to the checkout (`PI_ADAPTER_EXTENSION` in `./PiDriver.ts`). */
const PI_EXTENSION = "src/adapters/pi/extension.ts";

/** pi before 0.84.4 rejects `clear_queue`, which steer and interrupt need (#8). */
const MIN_PI_VERSION = "0.84.4";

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
const piExtensionCheck = (host: DoctorHost): Check => {
  const extension = NodePath.join(host.repoRoot, PI_EXTENSION);
  return NodeFS.existsSync(extension)
    ? { id: "pi-extension", status: "ok", summary: `pi extension at ${extension}.` }
    : {
        id: "pi-extension",
        status: "fail",
        summary: `The pi extension is missing from ${extension}, so pi Threads get no Adapter.`,
        fix: `Restore it from git: \`git -C ${JSON.stringify(host.repoRoot)} checkout -- ${JSON.stringify(PI_EXTENSION)}\`.`,
      };
};

/** The CLI and its version, then the extension. */
export const piChecks = Effect.fn("doctor.piChecks")(function* (host: DoctorHost) {
  return [yield* piCheck(host), piExtensionCheck(host)];
});
