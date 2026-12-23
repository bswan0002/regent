/**
 * Custom subcommands (#175): `regent <name>` that names no built-in command runs `regent-<name>`
 * from PATH, as `git <name>` runs `git-<name>`. These run the real CLI with a temporary PATH.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes executables to a temporary PATH directory and runs the real CLI.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vite-plus/test";
import { isAlive, runCli, RUNS_ON_NODE, spawnCli } from "./cliProcess.ts";

const dirs: Array<string> = [];
const tempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-sub-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** A PATH holding `scripts` as executables, then the system directories `sh` needs. */
const pathWith = (scripts: Record<string, string>) => {
  const bin = tempDir();
  for (const [name, body] of Object.entries(scripts)) {
    NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return `${bin}:/usr/bin:/bin`;
};

const envWith = (scripts: Record<string, string>) => ({
  PATH: pathWith(scripts),
  REGENT_STATE_DIR: tempDir(),
  NO_COLOR: "1",
});

/**
 * Starts `regent sleeper`, whose command runs `script` and then loops. When the test ends, regent and
 * that command are killed by their pids if they may still run, so a failure ends at the test's
 * timeout and nothing holds the worker's pipes (#200). The loop also ends once regent is gone, for
 * a command killed before it wrote its pid.
 */
const startRegentSleeper = (script: string, nodeOptions?: string) => {
  // Its own directory: afterEach empties `dirs` before the cleanup below reads the pid.
  const pidDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-sub-pid-"));
  const pidFile = NodePath.join(pidDir, "pid");
  const env = envWith({
    "regent-sleeper": [
      `echo $$ > '${pidFile}'`,
      script,
      "while kill -0 $PPID 2>/dev/null; do sleep 1 </dev/null >/dev/null 2>&1; done",
    ].join("\n"),
  });
  const regent = spawnCli(
    ["sleeper"],
    nodeOptions === undefined
      ? env
      : { ...env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} ${nodeOptions}` },
  );
  onTestFinished(() => {
    const command = NodeFS.existsSync(pidFile) ? Number(NodeFS.readFileSync(pidFile, "utf8")) : 0;
    NodeFS.rmSync(pidDir, { recursive: true, force: true });
    // regent exits with a code only after its command has exited.
    if (regent.exitCode !== null) return;
    if (regent.signalCode === null) regent.kill("SIGKILL");
    if (command > 0 && isAlive(command)) process.kill(command, "SIGKILL");
  });
  let stdout = "";
  const ready = new Promise<void>((done) =>
    regent.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("ready\n")) done();
    }),
  );
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    regent.once("exit", (code, signal) => done({ code, signal })),
  );
  const closed = new Promise<void>((done) => regent.once("close", () => done()));
  return { regent, ready, exited, closed, stdout: () => stdout };
};

describe("regent <name> with regent-<name> on PATH", () => {
  it("runs it with the remaining arguments verbatim and exits with its code", async () => {
    const env = envWith({
      "regent-foo": `printf '%s|' "$@"; echo; echo to-stderr >&2; exit 3`,
    });

    const run = await runCli(["foo", "a b", "--json", "-x"], env);

    expect(run).toEqual({ code: 3, stdout: "a b|--json|-x|\n", stderr: "to-stderr\n" });
  });

  it("gives it the terminal's stdin", async () => {
    const env = envWith({ "regent-echo": "cat" });

    const child = spawnCli(["echo"], env);
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    const exited = new Promise<number | null>((done) => child.once("close", done));

    child.stdin.end("typed\n");

    expect(await exited).toBe(0);
    expect(stdout).toBe("typed\n");
  });

  it("exits with 128 plus the signal that killed it", async () => {
    const env = envWith({ "regent-die": "kill -TERM $$" });

    const run = await runCli(["die"], env);

    expect(run.code).toBe(128 + NodeOS.constants.signals.SIGTERM);
  });

  it("passes a SIGTERM sent to regent on to it, and waits for it", async () => {
    const run = startRegentSleeper(`trap 'echo terminated; exit 5' TERM; echo ready`);
    await run.ready;

    run.regent.kill("SIGTERM");

    expect(await run.exited).toEqual({ code: 5, signal: null });
    await run.closed;
    expect(run.stdout()).toBe("ready\nterminated\n");
  });

  // #200: the preload sends it after the spawn returns and before the next line runs.
  // Bun takes no `NODE_OPTIONS=--import`.
  it.skipIf(!RUNS_ON_NODE)(
    "passes on a SIGTERM that reaches regent as the spawn returns",
    async () => {
      const preload = NodePath.resolve(import.meta.dirname, "fixtures/sigterm-after-spawn.ts");
      const run = startRegentSleeper(":", `--import="${preload}"`);

      expect(await run.exited).toEqual({
        code: 128 + NodeOS.constants.signals.SIGTERM,
        signal: null,
      });
      await run.closed;
    },
  );

  it("never shadows a built-in command", async () => {
    const env = envWith({ "regent-daemon": "echo shadowed; exit 9" });

    const run = await runCli(["daemon", "stop"], env);

    expect(run).toEqual({ code: 0, stdout: "Regent daemon is not running.\n", stderr: "" });
  });
});

describe("regent <name> with no regent-<name> on PATH", () => {
  it("gives the unknown-command error", async () => {
    const env = envWith({ "regent-other": "exit 9", "not-regent-foo": "exit 9" });
    NodeFS.writeFileSync(NodePath.join(env.PATH.split(":")[0]!, "regent-foo"), "#!/bin/sh\n", {
      mode: 0o644,
    });

    const run = await runCli(["foo"], env);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('Unknown subcommand "foo" for "regent"');
  });
});

describe("regent --help", () => {
  it("mentions custom subcommands", async () => {
    const run = await runCli(["--help"], envWith({}));

    expect(run.stdout).toContain("runs `regent-<name>` from your PATH");
  });
});
