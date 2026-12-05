/**
 * How the CLI fails: as JSON with `--json`, and with refusals outside the user's own shell. These run
 * in-process (`cliInProcess.ts`) and spawn nothing. A refusal runs in a state directory with no
 * daemon, so a command that reached for one would ask the launcher stand-in to start it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a broken project file for the daemon to read.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";
import { makeCli, type CliOptions } from "./cliInProcess.ts";
import { tempStateDir } from "./harness.ts";
import { makeWorld } from "./world.ts";

/** A CLI whose state directory has no daemon, and never gets one: the launcher only records. */
const noDaemon = Effect.gen(function* () {
  const root = yield* tempStateDir;
  const stateDir = NodePath.join(root, "state");
  return { stateDir, ...makeCli({ root, stateDir }) };
});

/** A failing `regent <args> --json`: one JSON object on stdout, exit code 1. */
const failure = (
  run: ReturnType<typeof makeCli>["run"],
  args: ReadonlyArray<string>,
  options?: CliOptions,
) =>
  Effect.map(run([...args, "--json"], options), (result) => {
    expect(result.code).toBe(1);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    return { ...result, json: JSON.parse(result.stdout) as { error: Record<string, string> } };
  });

describe("regent --json failures", () => {
  it.effect("print daemon rejections, unknown names, and config errors as JSON", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      NodeFS.writeFileSync(
        NodePath.join(world.root, "config", "projects", "broken.toml"),
        "root = 5\n",
      );
      const { run } = makeCli(world);

      const unknownThread = yield* failure(run, ["show", "leda"]);
      expect(unknownThread.json).toEqual({
        error: {
          tag: "CallFailed",
          code: "rejected",
          message: 'No live Thread named "leda" anywhere.',
        },
      });
      expect(unknownThread.stderr).toBe("");
      // The verbs' own errors for a name that matches no Thread print as the daemon's rejection.
      for (const args of [
        ["send", "leda", "Hi."],
        ["stop", "leda"],
        ["delegate", "--parent", "leda", "Go."],
      ]) {
        expect((yield* failure(run, args)).json).toEqual(unknownThread.json);
      }

      expect((yield* failure(run, ["new", "--project", "nope"])).json).toMatchObject({
        error: { tag: "CallFailed", code: "rejected", message: expect.stringContaining('"nope"') },
      });
      expect((yield* failure(run, ["new", "--project", "broken"])).json).toMatchObject({
        error: {
          tag: "CallFailed",
          code: "rejected",
          message: expect.stringContaining("disabled by an invalid config file"),
        },
      });
      expect((yield* failure(run, ["workspace", "rm", "impl"])).json).toEqual({
        error: {
          tag: "CallFailed",
          code: "rejected",
          message: 'No Thread "impl" has an isolated workspace.',
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("print parse errors as JSON, with the help on stderr", () =>
    Effect.gen(function* () {
      const { run, starts } = yield* noDaemon;
      expect((yield* failure(run, ["bogus"])).json.error.tag).toBe("UnknownSubcommand");
      const missing = yield* failure(run, ["show"]);
      expect(missing.json).toEqual({
        error: { tag: "MissingArgument", message: "Missing required argument: thread" },
      });
      expect(missing.stderr).toContain("USAGE");
      expect((yield* failure(run, ["new", "--harness", "nope"])).json.error).toMatchObject({
        tag: "InvalidValue",
        message: expect.stringContaining('Expected: "claude" | "pi"'),
      });
      expect(starts).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("print connection failures as JSON", () =>
    Effect.gen(function* () {
      const root = yield* tempStateDir;
      const longDir = NodePath.join(root, "a-state-directory-name-long-enough-".repeat(3));
      const tooLong = yield* failure(makeCli({ root, stateDir: longDir }).run, [
        "daemon",
        "status",
      ]);
      expect(tooLong.json.error).toMatchObject({ tag: "SocketPathTooLong" });
      expect(tooLong.stderr).toBe("");

      // The launcher stand-in's daemon exits at once, as one that cannot open its database does.
      const { run, starts, stateDir } = yield* noDaemon;
      const unstartable = yield* failure(run, ["list"]);
      expect(unstartable.json.error).toMatchObject({
        tag: "DaemonStartFailed",
        message: expect.stringContaining("did not start"),
      });
      expect(starts).toEqual([stateDir]);
    }).pipe(Effect.scoped),
  );
});

const AGENT_SHELL =
  "This shell belongs to a Regent Thread (REGENT_THREAD or REGENT_TOKEN is set), so Regent will not act for the human from it.";
const HOOK_SHELL = `This shell belongs to a Regent hook (${HOOK_CREDENTIAL_VARIABLE} is set), so Regent acts for the hook, not the human.`;
const UNPROVEN = `${AGENT_SHELL} It cannot prove which Thread it is either. Agents send Messages with the regent_send tool.`;

/** The shells that are not the user's, as `shellIdentity` tells them apart. */
const SHELLS = {
  /** A Claude agent's tool call: it proves its Thread with its session. */
  agent: { REGENT_THREAD: "thread-1", REGENT_TOKEN: "k", CLAUDE_CODE_SESSION_ID: "s" },
  /** An agent's variables and no session, so it cannot prove which Thread it is. */
  unproven: { REGENT_THREAD: "thread-1", REGENT_TOKEN: "k" },
  /** A hook's, with a credential from a run whose daemon is gone. */
  hook: { [HOOK_CREDENTIAL_VARIABLE]: "stale" },
} as const;

type Shell = keyof typeof SHELLS;

const onlyTheHuman = (what: string) => `Only the human can ${what}, from their own shell.`;

/** The refusals of something only the user may do, in every shell but theirs, worded for whose it is. */
const inEveryOtherShell = (what: string): Record<Shell, string> => ({
  agent: `${AGENT_SHELL} ${onlyTheHuman(what)}`,
  unproven: `${AGENT_SHELL} ${onlyTheHuman(what)}`,
  hook: `${HOOK_SHELL} ${onlyTheHuman(what)}`,
});

/**
 * Every refusal the CLI makes before it reaches for a daemon: `regent <args>`, and its message
 * in each shell that refuses it. A shell a row leaves out is not refused by the CLI.
 */
const REFUSALS: ReadonlyArray<readonly [ReadonlyArray<string>, Partial<Record<Shell, string>>]> = [
  // #188: an agent must not take down the daemon every Thread runs in.
  [["daemon", "stop"], inEveryOtherShell("stop the daemon")],
  [["daemon", "restart"], inEveryOtherShell("restart the daemon")],
  // The user speaking resets the Wake budget, so an agent could reset its own.
  [["budget", "lead", "--reset"], inEveryOtherShell("reset a Wake budget")],
  // A hook never answers a question (ADR-0015); an agent answers its own through the daemon.
  [["answer", "q-1", "yes"], { hook: `${HOOK_SHELL} ${onlyTheHuman("answer a question")}` }],
  [["approve", "abcd1234"], inEveryOtherShell("answer an approval")],
  [["deny", "abcd1234", "no"], inEveryOtherShell("answer an approval")],
  [
    ["set", "lead", "--permission-mode", "bypassPermissions"],
    inEveryOtherShell("change a Thread's settings"),
  ],
  // An agent cancels only its own waits, with regent_cancel (#716).
  [["cancel", "wait-1"], inEveryOtherShell("cancel a wait")],
  [["workspace", "rm", "impl", "--force"], inEveryOtherShell("remove a workspace")],
  // A project bounds where Threads are created and placed: only the user changes the set (#487).
  [["project", "rm", "demo"], inEveryOtherShell("remove a project")],
  [["project", "rename", "demo", "web"], inEveryOtherShell("rename a project")],
  [["tui"], inEveryOtherShell("open Threads from regent tui")],
  // `--here` runs a TUI in this terminal, which must not be an agent's tool call.
  [["attach", "worker", "--here"], inEveryOtherShell("run a Thread's TUI with --here")],
  [["new", "--attach", "--here"], inEveryOtherShell("run a Thread's TUI with --here")],
  // A shell that cannot prove its Thread sends nothing, rather than send as the user.
  [["send", "lead", "hi"], { unproven: UNPROVEN }],
  // An agent may rename or archive only its descendants (#272), so it must prove which it is.
  [["rename", "lead", "boss"], { unproven: UNPROVEN }],
  [["archive", "lead"], { unproven: UNPROVEN }],
];

describe("regent outside the user's own shell", () => {
  it.effect.each(
    REFUSALS.flatMap(([args, refusals]) =>
      Object.entries(refusals).map(([shell, message]) => ({
        args,
        shell: shell as Shell,
        message,
      })),
    ),
  )("refuses `$args` in a $shell shell, and starts no daemon", ({ args, shell, message }) =>
    Effect.gen(function* () {
      const { run, starts } = yield* noDaemon;
      expect(yield* run(args, { env: SHELLS[shell] })).toEqual({
        code: 1,
        stdout: "",
        stderr: `regent: ${message}\n`,
      });
      expect(starts).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("never starts a hook's daemon, which ran its hook and is gone", () =>
    Effect.gen(function* () {
      const { run, starts } = yield* noDaemon;
      const sent = yield* run(["send", "lead", "hi"], { env: SHELLS.hook });
      expect(sent.code).toBe(1);
      expect(sent.stderr).toMatch(
        /^regent: This hook's daemon is not running \(.+\), so its run has ended\.\n$/,
      );
      expect(starts).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("prints a refusal as JSON with --json", () =>
    Effect.gen(function* () {
      const { run } = yield* noDaemon;
      const refused = yield* failure(run, ["daemon", "stop"], { env: SHELLS.agent });
      expect(refused.json).toEqual({
        error: { tag: "AgentShellRefused", message: inEveryOtherShell("stop the daemon").agent },
      });
      expect(refused.stderr).toBe("");
    }).pipe(Effect.scoped),
  );
});
