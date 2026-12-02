/** A fake `rex` CLI, a shell script that records how it was called, for the Rex Layout. */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a fake executable and reads what it recorded.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Real `rex block inspect --json` also prints the block's API, about 100 KB. */
const REX_API = { description: "x".repeat(100_000) };

/**
 * A fake `rex` that logs every call's argv. `ls --json` lists `sessions`; `block inspect` places
 * the blocks in `blocks` (block id to session label and window), and fails for any other block;
 * `window new --json` names the new window `window:new`; `window move` fails after `window:closed`.
 * `api call` with `-` records its input.
 */
export const fakeRex = (
  dir: string,
  sessions: ReadonlyArray<string>,
  blocks: Record<string, { readonly session: string; readonly window: string }> = {},
) => {
  const log = NodePath.join(dir, "rex.log");
  const inputs = NodePath.join(dir, "rex.input");
  const listed = JSON.stringify({
    sessions: sessions.map((label) => ({ session_id: `session:${label}`, label })),
  });
  const inspected = Object.entries(blocks)
    .map(
      ([block, { session, window }]) =>
        `  ${block}) printf '%s' '${JSON.stringify({ session_id: `session:${session}`, block: { block_id: block, window_id: window }, api: REX_API })}' ;;`,
    )
    .join("\n");
  const path = NodePath.join(dir, "rex");
  NodeFS.writeFileSync(
    path,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${log}'`,
      `if [ "$1" = ls ]; then printf '%s' '${listed}'; fi`,
      `if [ "$1 $2" = "window new" ]; then printf '%s' '{"window_id":"window:new"}'; fi`,
      'if [ "$1 $2 $7" = "window move window:closed" ]; then echo "window not found" >&2; exit 3; fi',
      `if [ "$1 $2 $6" = "api call -" ]; then cat >> '${inputs}'; printf '\\n' >> '${inputs}'; fi`,
      'if [ "$1 $2" = "block inspect" ]; then',
      '  case "$5" in',
      inspected,
      '  *) echo "block target \\"$5\\" not found" >&2; exit 3 ;;',
      "  esac",
      "fi",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return {
    path,
    calls: () =>
      NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [],
    /** Each `api call` input, parsed. */
    inputs: () =>
      NodeFS.existsSync(inputs)
        ? NodeFS.readFileSync(inputs, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as unknown)
        : [],
  };
};
