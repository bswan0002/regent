/**
 * A fake `regent` CLI, a shell script that records how it was called and answers from canned
 * replies, for the logic of scripts that call `regent`. Its counterpart for `rex` is `fakeRex.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a fake executable and reads what it recorded.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface FakeRegentReply {
  /** Printed on stdout: a string as it is, anything else as JSON. */
  readonly stdout?: unknown;
  readonly stderr?: string;
  readonly code?: number;
}

interface FakeRegentCall {
  readonly argv: ReadonlyArray<string>;
  /** The directory it was called from. */
  readonly cwd: string;
}

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * A fake `regent` in `dir`. A call whose argv, joined by spaces, is a key of `replies` prints
 * that reply and exits with its code; any other call prints nothing and exits 0.
 */
export const fakeRegent = (dir: string, replies: Record<string, FakeRegentReply> = {}) => {
  const log = NodePath.join(dir, "regent.calls");
  const cases = Object.entries(replies).map(([argv, reply]) => {
    const stdout = typeof reply.stdout === "string" ? reply.stdout : JSON.stringify(reply.stdout);
    return [
      `  ${quoted(argv)})`,
      reply.stdout === undefined ? "" : `    printf '%s' ${quoted(stdout)}`,
      reply.stderr === undefined ? "" : `    printf '%s' ${quoted(reply.stderr)} >&2`,
      `    exit ${reply.code ?? 0} ;;`,
    ]
      .filter((line) => line !== "")
      .join("\n");
  });
  NodeFS.writeFileSync(
    NodePath.join(dir, "regent"),
    [
      "#!/bin/sh",
      // One write per call, so a reader never sees half a call.
      "us=$(printf '\\037'); call=\"$PWD$us\"",
      'for arg in "$@"; do call="$call$arg$us"; done',
      `printf '%s\\036' "$call" >> ${quoted(log)}`,
      'case "$*" in',
      ...cases,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const recorded = (): ReadonlyArray<FakeRegentCall> =>
    NodeFS.existsSync(log)
      ? NodeFS.readFileSync(log, "utf8")
          .split("\x1e")
          .filter((call) => call !== "")
          .map((call) => {
            const [cwd, ...argv] = call.split("\x1f").slice(0, -1);
            return { cwd: cwd!, argv };
          })
      : [];
  return {
    /** Each call's argv, exactly. */
    argvs: () => recorded().map((call) => call.argv),
    /** Each call's argv, joined by spaces. */
    calls: () => recorded().map((call) => call.argv.join(" ")),
    /** The directory each call ran in. */
    cwds: () => recorded().map((call) => call.cwd),
  };
};
