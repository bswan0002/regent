/**
 * Custom subcommands (#175): `regent <name>` that names no built-in command runs `regent-<name>`
 * from PATH, as `git <name>` runs `git-<name>`. These run the real CLI with a temporary PATH.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes executables to a temporary PATH directory and runs the real CLI.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vite-plus/test";
import { runCli, spawnCli } from "./cliProcess.ts";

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
 * Starts `regent wait`, whose `regent-wait` runs `script` and then waits as long as regent runs.
 * `nodeOptions` are added to regent's `NODE_OPTIONS`. When the test ends, regent is killed by the
 * pid it was spawned with if it still runs, and the command then ends on its own. So a failure
 * ends at the test's timeout, with nothing left holding the test worker's pipes (#200).
 */
const startWaiting = (script: string, nodeOptions?: string) => {
  const env = envWith({
    "regent-wait": `${script}\nwhile kill -0 $PPID 2>/dev/null; do sleep 1; done`,
  });
  const regent = spawnCli(
    ["wait"],
    nodeOptions === undefined
      ? env
      : { ...env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} ${nodeOptions}` },
  );
  onTestFinished(() => {
    if (regent.exitCode === null && regent.signalCode === null) regent.kill("SIGKILL");
  });
  let stdout = "";
  regent.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  const ready = new Promise<void>((done) =>
    regent.stdout.on("data", () => stdout.includes("ready\n") && done()),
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
    const run = startWaiting(`trap 'echo terminated; exit 5' TERM; echo ready`);
    await run.ready;

    run.regent.kill("SIGTERM");

    expect(await run.exited).toEqual({ code: 5, signal: null });
    await run.closed;
    expect(run.stdout()).toBe("ready\nterminated\n");
  });

  // #200: under load, a SIGTERM could reach regent after the spawn but before its handler, which
  // ended regent and left the command running. The preload sends it in exactly that window.
  it("passes on a SIGTERM that reaches regent as the spawn returns", async () => {
    const preload = NodePath.resolve(import.meta.dirname, "fixtures/sigterm-after-spawn.ts");
    const run = startWaiting(":", `--import="${preload}"`);

    expect(await run.exited).toEqual({
      code: 128 + NodeOS.constants.signals.SIGTERM,
      signal: null,
    });
    await run.closed;
  });

  it("never shadows a built-in command", async () => {
    const env = envWith({ "regent-daemon": "echo shadowed; exit 9" });

    const run = await runCli(["daemon", "stop"], env);

    expect(run).toEqual({ code: 0, stdout: "regent Daemon is not running.\n", stderr: "" });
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
