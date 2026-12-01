/**
 * The `pi --mode rpc` command line.
 *
 * Adapted from t3code `buildPiRpcLaunch` (`packages/provider-pi/src/server/mcpInjection.ts:249-324`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md. Kept: the order `--mode rpc --session <file>`
 * first. Deviations:
 * - regent runs Ben's own `pi` launcher with his packages (#1, story 35), so there are no
 *   generated extensions, MCP credentials, or tool restrictions to append. The regent pi
 *   extension (the Adapter) is added with Attach and agent messaging (#6, #9).
 * - No user launch args yet: Projects have no pi arguments, so t3code's reserved-flag check
 *   has nothing to check. It returns when Roles carry launch settings (step 4).
 * - `--model` is passed on every launch, as #1 asks of Claude, so a resumed session never
 *   runs on whatever model pi last used.
 */
export const buildPiRpcLaunch = (input: {
  readonly sessionPath: string | undefined;
  readonly model: string;
}): ReadonlyArray<string> => [
  "--mode",
  "rpc",
  ...(input.sessionPath === undefined ? [] : ["--session", input.sessionPath]),
  "--model",
  input.model,
];
