/** A fake `rex` CLI, a shell script that records how it was called, for the Rex layout. */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a fake executable and reads what it recorded.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** A client as `rex client ls --json` lists it, with the fields the Rex layout reads. */
export interface FakeRexClient {
  readonly client_id: string;
  readonly info?: { readonly kind?: string };
  readonly session_ids?: ReadonlyArray<string> | null;
  readonly connection_state?: string;
}

/** How `block inspect` runs its print command, by `inspectOutput`. */
const inspectPrint = {
  now: (print: string) => print,
  late: (print: string) => `{ sleep 0.3; ${print}; } &`,
  held: (print: string) => `${print}; sleep 5 &`,
};

/** Real `rex block inspect --json` also prints the block's API, about 100 KB. */
const REX_API = { description: "x".repeat(100_000) };

/**
 * A fake `rex` that logs every call's argv. `ls --json` lists `sessions`; `block inspect` places
 * the blocks in `blocks` (block id to session label and window), and fails for any other block;
 * `window new --json` names the new window `window:new`; `window move` fails after `window:closed`.
 * `api call` with `-` and `do` record their input, and `session.new_layer` names the new layer
 * `layer:new`. `do` runs no Lua.
 * `block call ... process` reports the cwd `cwds` gives the block. `client ls --json` lists
 * `clients`; `new --json` names the new session `session:<label>` and its tab `window:new`.
 * `inspectOutput` sets when `block inspect` prints a block it places: `late` prints it from a
 * process left running after `rex` exits, and `held` prints it, then leaves a process holding
 * stdout open for 5 s.
 */
export const fakeRex = (
  dir: string,
  sessions: ReadonlyArray<string>,
  blocks: Record<string, { readonly session: string; readonly window: string }> = {},
  {
    cwds = {},
    clients = [],
    inspectOutput = "now",
  }: {
    readonly cwds?: Record<string, string>;
    readonly inspectOutput?: "now" | "late" | "held";
    /** What `rex client ls --json` lists, as Rex prints each client. */
    readonly clients?: ReadonlyArray<FakeRexClient>;
  } = {},
) => {
  const argvLog = NodePath.join(dir, "rex.argv");
  const inputs = NodePath.join(dir, "rex.input");
  const listed = JSON.stringify({
    sessions: sessions.map((label) => ({ session_id: `session:${label}`, label })),
  });
  const inspected = Object.entries(blocks)
    .map(
      ([block, { session, window }]) =>
        `  ${block}) ${inspectPrint[inspectOutput](`printf '%s' '${JSON.stringify({ session_id: `session:${session}`, block: { block_id: block, window_id: window }, api: REX_API })}'`)} ;;`,
    )
    .join("\n");
  const processes = Object.entries(cwds)
    .map(
      ([block, cwd]) => `  ${block}) printf '%s' '${JSON.stringify({ foreground: { cwd } })}' ;;`,
    )
    .join("\n");
  const path = NodePath.join(dir, "rex");
  const argvs = () =>
    NodeFS.existsSync(argvLog)
      ? NodeFS.readFileSync(argvLog, "utf8")
          .split("\x1e")
          .filter((call) => call !== "")
          .map((call) => call.split("\x1f").slice(0, -1))
      : [];
  NodeFS.writeFileSync(
    path,
    [
      "#!/bin/sh",
      // One write per call, so a reader never sees half a call.
      "us=$(printf '\\037'); call=''",
      'for arg in "$@"; do call="$call$arg$us"; done',
      `printf '%s\\036' "$call" >> '${argvLog}'`,
      `if [ "$1" = ls ]; then printf '%s' '${listed}'; fi`,
      `if [ "$1 $2" = "client ls" ]; then printf '%s' '${JSON.stringify({ clients })}'; fi`,
      'if [ "$1" = new ]; then for arg in "$@"; do if [ "$arg" = --json ]; then',
      `  printf '{"session_id":"session:%s","initial_windows":[{"window_id":"window:new","block_ids":["block:new"]}]}' "$2"`,
      "fi; done; fi",
      `if [ "$1 $2" = "window new" ]; then printf '%s' '{"window_id":"window:new"}'; fi`,
      'if [ "$1 $2 $7" = "window move window:closed" ]; then echo "window not found" >&2; exit 3; fi',
      `if [ "$1 $2 $6" = "api call -" ]; then cat >> '${inputs}'; printf '\\036' >> '${inputs}'; fi`,
      `if [ "$1" = do ]; then cat >> '${inputs}'; printf '\\036' >> '${inputs}'; fi`,
      `if [ "$1 $2 $5" = "api call session.new_layer" ]; then printf '%s' '{"layer_id":"layer:new","block_ids":["block:new"],"revision":1}'; fi`,
      'if [ "$1 $2 $7" = "block call process" ]; then',
      '  case "$4" in',
      processes,
      '  *) echo "block target \\"$4\\" not found" >&2; exit 3 ;;',
      "  esac",
      "fi",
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
    /** Each call's argv, exactly. */
    argvs,
    /** Each call's argv, joined by spaces. */
    calls: () => argvs().map((argv) => argv.join(" ")),
    /** Each `api call` and `do` input, parsed. */
    inputs: () =>
      NodeFS.existsSync(inputs)
        ? NodeFS.readFileSync(inputs, "utf8")
            .split("\x1e")
            .filter((input) => input.trim() !== "")
            .map((input) => JSON.parse(input) as unknown)
        : [],
  };
};
