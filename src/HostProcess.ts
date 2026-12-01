/**
 * Host runtime facts as Context references, so Effect code reads them through the context and
 * tests can provide their own. Copied in part from t3code `packages/shared/src/HostProcess.ts`
 * (commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md. Regent takes only `Platform`, the one it
 * reads; the lint rule `regent/no-global-process-runtime` points here and exempts this file.
 */
import * as Context from "effect/Context";

export const Platform = Context.Reference<NodeJS.Platform>("regent/HostProcess/Platform", {
  defaultValue: () => process.platform,
});
