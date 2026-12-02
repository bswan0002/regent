/**
 * Lifecycle Hooks as real processes (#173): a Hook script reads its payload from stdin and calls
 * the real `regent` CLI back with its credential, across a process boundary. Also the runner's
 * exit and timeout reports, the shell-identity rules, and the `[hooks]` config.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a real Hook script and reads what it wrote.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { cliConnectOptions, shellIdentity } from "../src/cli/shellIdentity.ts";
import * as Config from "../src/config/Config.ts";
import { daemonEnv, hookEnv, scrubbedEnv } from "../src/env.ts";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";
import { processHookRunner } from "../src/hooks/HookRunner.ts";
import { BIN, daemonsFor, runCli } from "./cliProcess.ts";
import { setupDelegate } from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

/**
 * A Hook that, for Thread `trigger` only, saves its stdin and env, and runs `regent send`,
 * `regent budget --reset`, and `regent answer` as the Hook.
 */
const hookScript = (out: string) => `
import * as fs from "node:fs";
import * as child from "node:child_process";
const input = fs.readFileSync(0, "utf8");
const payload = JSON.parse(input);
if (payload.thread.name !== "trigger") process.exit(0);
const regent = (...args) => {
  const run = child.spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(BIN)}, ...args], { encoding: "utf8" });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
};
const results = {
  payload,
  cwd: process.cwd(),
  credential: process.env.${HOOK_CREDENTIAL_VARIABLE} ?? null,
  send: regent("send", "target", "From the hook."),
  reset: regent("budget", "target", "--reset"),
  answer: regent("answer", "q-1", "yes"),
};
// Written whole, then renamed, so the test never reads half of it.
fs.writeFileSync(${JSON.stringify(out + ".part")}, JSON.stringify(results));
fs.renameSync(${JSON.stringify(out + ".part")}, ${JSON.stringify(out)});
`;

interface ScriptResults {
  readonly payload: { readonly event: string; readonly thread: { readonly name: string } };
  readonly cwd: string;
  readonly credential: string | null;
  readonly send: { readonly code: number; readonly stdout: string; readonly stderr: string };
  readonly reset: { readonly code: number; readonly stderr: string };
  readonly answer: { readonly code: number; readonly stderr: string };
}

describe("a Hook process", () => {
  it.effect("calls regent back as itself, and is refused what only the human may do", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const out = NodePath.join(scratch, "results.json");
      const script = NodePath.join(scratch, "hook.mjs");
      NodeFS.writeFileSync(script, hookScript(out));
      const fixture = yield* setupDelegate({
        config: `[hooks.post-create]\nnudge = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
        hookRunner: processHookRunner,
      });
      const target = yield* fixture.regent.create("target");
      yield* fixture.regent.create("trigger");
      yield* waitFor(() => NodeFS.existsSync(out), { timeoutMs: 25_000 });
      const results = JSON.parse(NodeFS.readFileSync(out, "utf8")) as ScriptResults;

      expect(results.payload).toMatchObject({ event: "post-create", thread: { name: "trigger" } });
      expect(results.cwd).toBe(NodeFS.realpathSync(fixture.alpha));
      expect(results.credential).not.toBeNull();
      expect(results.send.code).toBe(0);
      expect(results.send.stdout).toContain("alpha/target");
      expect(results.reset.code).toBe(1);
      expect(results.reset.stderr).toContain(
        `This shell belongs to a regent Hook (${HOOK_CREDENTIAL_VARIABLE} is set), so regent acts for the Hook, not the human. Only the human can reset a Wake budget, from their own shell.`,
      );
      expect(results.answer.code).toBe(1);
      expect(results.answer.stderr).toContain("Only the human can answer a Question");

      const shown = yield* fixture.regent.show(target.id);
      expect(shown.recentMessages[0]).toMatchObject({
        sender: "hook:nudge",
        body: "From the hook.",
      });
      expect(fixture.hooks.runs).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the Hook runner", () => {
  const run = (argv: ReadonlyArray<string>, timeoutMs = 10_000) =>
    processHookRunner({
      argv,
      cwd: process.cwd(),
      env: { PATH: "/bin:/usr/bin" },
      input: "{}\n",
      timeoutMs,
    });

  it.effect("succeeds on exit 0, and reports a failure with the end of stderr", () =>
    Effect.gen(function* () {
      expect(yield* run(["/bin/sh", "-c", "cat >/dev/null"])).toEqual({ ok: true });
      expect(yield* run(["/bin/sh", "-c", "echo nope >&2; exit 3"])).toEqual({
        ok: false,
        detail: "/bin/sh exited with code 3: nope",
      });
      expect((yield* run(["/no/such/hook"])).ok).toBe(false);
    }),
  );

  it.live("kills a Hook that runs past its timeout", () =>
    Effect.gen(function* () {
      expect(yield* run(["/bin/sh", "-c", "echo started >&2; sleep 30"], 300)).toEqual({
        ok: false,
        detail: "/bin/sh ran past its 0.3 s timeout and was killed: started",
      });
    }),
  );
});

describe("a Hook's shell", () => {
  it("sends the run's credential, and an agent's shell cannot present one", () => {
    const hook = { [HOOK_CREDENTIAL_VARIABLE]: "c" };
    expect(shellIdentity(hook)).toEqual({ kind: "hook", credential: "c" });
    expect(cliConnectOptions(hook)).toEqual({ client: "cli", hook: { credential: "c" } });
    expect(cliConnectOptions({})).toEqual({ client: "cli" });
    for (const agent of [
      { REGENT_THREAD: "t", REGENT_TOKEN: "k", CLAUDE_CODE_SESSION_ID: "s" },
      { REGENT_THREAD: "t" },
      { REGENT_TOKEN: "k" },
    ]) {
      expect(shellIdentity({ ...agent, ...hook }).kind).toBe("refused");
    }
  });

  it("never reaches the Daemon's env or a launch's", () => {
    const base = { PATH: "/usr/bin", [HOOK_CREDENTIAL_VARIABLE]: "c" };
    expect(daemonEnv(base)).toEqual({ PATH: "/usr/bin" });
    expect(scrubbedEnv(base)).toEqual({ PATH: "/usr/bin" });
  });

  it("is never an agent's, even from a Daemon an agent's shell started", () => {
    const daemon = { PATH: "/usr/bin", REGENT_THREAD: "t", REGENT_TOKEN: "k", TMUX_PANE: "%1" };
    expect(hookEnv(daemon, { [HOOK_CREDENTIAL_VARIABLE]: "c" })).toEqual({
      PATH: "/usr/bin",
      [HOOK_CREDENTIAL_VARIABLE]: "c",
    });
  });

  it("starts no Daemon, and refuses what only the human may do", async () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(process.env["TMPDIR"] ?? "/tmp", "rg-"));
    const hook = { REGENT_STATE_DIR: stateDir, [HOOK_CREDENTIAL_VARIABLE]: "stale" };
    const send = await runCli(["send", "lead", "hi"], hook);
    expect(send.code).toBe(1);
    expect(send.stderr).toContain("so its run has ended");
    const approve = await runCli(["approve", "abcd1234"], hook);
    expect(approve.code).toBe(1);
    expect(approve.stderr).toContain("Only the human can answer an Approval");
    expect(daemonsFor(stateDir)).toEqual([]);
    NodeFS.rmSync(stateDir, { recursive: true, force: true });
  });
});

describe("the [hooks] config", () => {
  const settingsFrom = (toml: string, files: Record<string, string> = {}) =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      NodeFS.writeFileSync(NodePath.join(dir, "config.toml"), toml);
      for (const [name, text] of Object.entries(files)) {
        NodeFS.writeFileSync(NodePath.join(dir, name), text);
      }
      return { dir, settings: Config.load(dir).settings };
    });

  it.effect("takes an argv, a script path, or a table of named commands, in order", () =>
    Effect.gen(function* () {
      const { dir, settings } = yield* settingsFrom(
        [
          "[hooks]",
          'post-create = ["notify-send", "created"]',
          'post-archive = "archived.sh"',
          "[hooks.post-attention]",
          'zeta = ["z"]',
          'alpha = "archived.sh"',
        ].join("\n"),
        { "archived.sh": "#!/bin/sh\n" },
      );
      const file = NodePath.join(dir, "config.toml");
      const script = NodePath.join(dir, "archived.sh");
      expect("problem" in settings ? settings : settings.hooks).toEqual([
        {
          event: "post-create",
          name: "post-create",
          argv: ["notify-send", "created"],
          source: file,
        },
        { event: "post-archive", name: "post-archive", argv: [script], source: file },
        { event: "post-attention", name: "zeta", argv: ["z"], source: file },
        { event: "post-attention", name: "alpha", argv: [script], source: file },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses an unknown event and notify_command, but leaves a missing script to fail",
    () =>
      Effect.gen(function* () {
        const { dir, settings } = yield* settingsFrom('[hooks]\npost-create = "gone.sh"');
        expect("problem" in settings ? settings : settings.hooks[0]?.argv).toEqual([
          NodePath.join(dir, "gone.sh"),
        ]);
        const unknown = (yield* settingsFrom('[hooks]\npost-turn = ["x"]')).settings;
        expect(unknown).toMatchObject({ key: "hooks.post-turn" });
        const notify = (yield* settingsFrom('notify_command = ["x"]')).settings;
        expect(notify).toMatchObject({ key: "notify_command" });
      }).pipe(Effect.scoped),
  );
});
