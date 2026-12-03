/**
 * Lifecycle Hooks as real processes (#173): a Hook script reads its payload from stdin and calls
 * the real `regent` CLI back with its credential, across a process boundary. Also the runner's
 * exit and timeout reports. `hookConfig.test.ts` covers `[hooks]`, and `shellIdentity.test.ts` and
 * `env.test.ts` a Hook's shell and env.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a real Hook script and reads what it wrote.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";
import { processHookRunner } from "../src/hooks/HookRunner.ts";
import { BIN } from "./cliProcess.ts";
import { setupDelegate } from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";

/**
 * A Hook that, for Thread `trigger` only, saves its stdin and env, and runs `regent send` as the
 * Hook. What the CLI refuses a Hook's shell is in `cliFailures.test.ts`, in-process.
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
}

describe("a Hook process", () => {
  it.effect("calls regent back as itself", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const out = NodePath.join(scratch, "results.json");
      const script = NodePath.join(scratch, "hook.mjs");
      NodeFS.writeFileSync(script, hookScript(out));
      const fixture = yield* setupDelegate({
        config: `[hooks.post-create]\nnudge = [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}]\n`,
        hookRunner: processHookRunner,
      });
      const target = (yield* fixture.verbs.ben.create({
        where: { project: "alpha" },
        name: "target",
      })).thread;
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "trigger" });
      // The Hook's process runs inside the Hook run's effect, so the drain waits for it to exit.
      yield* fixture.drain();
      expect(NodeFS.existsSync(out)).toBe(true);
      const results = JSON.parse(NodeFS.readFileSync(out, "utf8")) as ScriptResults;

      expect(results.payload).toMatchObject({ event: "post-create", thread: { name: "trigger" } });
      expect(results.cwd).toBe(NodeFS.realpathSync(fixture.alpha));
      expect(results.credential).not.toBeNull();
      expect(results.send.code).toBe(0);
      expect(results.send.stdout).toContain("alpha/target");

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
