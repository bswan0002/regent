/**
 * The workflow guide's examples (#168), run as the guide ships them from `docs/user/examples`, so
 * they can't drift from the regent they document. `defaultLayout.live.test.ts` and
 * `workflowGuide.live.test.ts` cover real Rex. A recipe runs end to end on one harness only: the
 * harness changes just the shell's session variable, which `shellIdentity.test.ts` covers (#323).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the example scripts as processes and installs them in a config directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { BUILT_IN_HARNESSES } from "../src/harness/builtIn.ts";
import { type HookRunner, processHookRunner } from "../src/hooks/HookRunner.ts";
import { setupAttach } from "./attachFixture.ts";
import { makeCli, regentInProcess } from "./cliInProcess.ts";
import { field, piTurn, setupCreate, single } from "./createFixture.ts";
import { fakeRegent, type FakeRegentReply } from "./fakeRegent.ts";
import { fakeRex } from "./fakeRex.ts";
import { tempStateDir } from "./harness.ts";
import { setupPullRequests } from "./pullRequestFixture.ts";

const EXAMPLES = NodePath.resolve(import.meta.dirname, "../docs/user/examples");
const example = (...path: ReadonlyArray<string>) => NodePath.join(EXAMPLES, ...path);
/** The system's tools, such as `sh` and `jq`, and nothing of this machine's `regent` or `rex`. */
const SYSTEM_PATH = "/usr/bin:/bin";

interface ScriptRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface ScriptOptions {
  readonly args?: ReadonlyArray<string>;
  readonly input?: string;
  /** Its whole environment beside `PATH`: nothing comes from this process's. */
  readonly env?: Record<string, string>;
  readonly cwd?: string;
}

/** Runs an example script with `PATH` as given, as a layout or hook or custom subcommand runs. */
const runScript = (script: string, path: string, options: ScriptOptions = {}) =>
  Effect.promise(
    () =>
      new Promise<ScriptRun>((resolve, reject) => {
        const child = NodeChildProcess.spawn(script, options.args ?? [], {
          env: { ...options.env, PATH: path },
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
        child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
        // A script that exits without reading its input closes the pipe first.
        child.stdin.on("error", () => {});
        child.stdin.end(options.input ?? "");
      }),
  );

describe("the example layout scripts", () => {
  const command = [
    "/usr/bin/env",
    "REGENT_STATE_DIR=/state dir",
    "/bin/node",
    "/regent/bin/regent.ts",
    "attach",
    "t-1",
    "--here",
  ];
  const cwd = "/code/alpha work";
  const ALPHA = { name: "alpha", root: "/code/alpha", rexSession: "alpha" };
  const request = (origin: string | null, focus: boolean, project: typeof ALPHA | null) =>
    JSON.stringify({
      version: 1,
      thread: { id: "t-1", name: "reviewer-1" },
      project,
      harness: "codex",
      cwd,
      origin: origin === null ? null : { block: origin },
      parent: { id: "t-0", name: "lead", block: origin },
      requestedBy: "hook:follow",
      focus,
      command,
    }) + "\n";

  /** Runs `layouts/<name>` against a fake `rex` that places `block:origin` in window `window:origin`. */
  const layout = (
    name: string,
    origin: string | null,
    focus: boolean,
    project: typeof ALPHA | null = ALPHA,
  ) =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha"], {
        "block:origin": { session: "alpha", window: "window:origin" },
      });
      const { code, stderr } = yield* runScript(example("layouts", name), `${dir}:${SYSTEM_PATH}`, {
        input: request(origin, focus, project),
      });
      return { run: { code, stderr }, rex };
    });

  /** The floating layer a float layout asks for. It passes no PATH: regent gives the TUI the Thread's (#497). */
  const layer = (bounds: ReadonlyArray<number>, focus: boolean) => ({
    window_id: "window:origin",
    bounds,
    focus,
    layout: {
      block: {
        flavor: "com.superlogical.terminal.shell",
        label: "reviewer-1",
        options: { command, cwd },
      },
    },
  });

  it.effect("float.sh floats the TUI over the origin's tab, focused when the request says", () =>
    Effect.gen(function* () {
      const { run, rex } = yield* layout("float.sh", "block:origin", true);
      expect(run).toEqual({ code: 0, stderr: "" });
      expect(rex.argvs()).toEqual([
        ["block", "inspect", "-s", "block:origin", "block:origin", "--json"],
        ["api", "call", "-s", "block:origin", "session.new_layer", "-"],
      ]);
      expect(rex.inputs()).toEqual([layer([0.1, 0.1, 0.8, 0.8], true)]);
    }).pipe(Effect.scoped),
  );

  it.effect("float-minimized.sh floats it over the origin's tab, then minimizes it", () =>
    Effect.gen(function* () {
      const { run, rex } = yield* layout("float-minimized.sh", "block:origin", true);
      expect(run).toEqual({ code: 0, stderr: "" });
      expect(rex.argvs()).toEqual([
        ["block", "inspect", "-s", "block:origin", "block:origin", "--json"],
        ["api", "call", "-s", "block:origin", "session.new_layer", "-"],
        ["api", "call", "-s", "block:origin", "session.set_layer_state", "-"],
      ]);
      expect(rex.inputs()).toEqual([
        layer([0.5, 0.05, 0.48, 0.9], false),
        { layer_id: "layer:new", state: "minimized" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("tab-after-origin.sh opens a tab in the origin's session, right after its tab", () =>
    Effect.gen(function* () {
      const { run, rex } = yield* layout("tab-after-origin.sh", "block:origin", false);
      expect(run).toEqual({ code: 0, stderr: "" });
      expect(rex.argvs()).toEqual([
        ["block", "inspect", "-s", "block:origin", "block:origin", "--json"],
        [
          "window",
          "new",
          "-s",
          "session:alpha",
          "reviewer-1",
          "-c",
          cwd,
          "--focus=false",
          "--json",
          "--",
          ...command,
        ],
        ["window", "move", "-s", "session:alpha", "window:new", "--after", "window:origin"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("split.sh splits the origin, putting the TUI on its right", () =>
    Effect.gen(function* () {
      const { run, rex } = yield* layout("split.sh", "block:origin", true);
      expect(run).toEqual({ code: 0, stderr: "" });
      expect(rex.argvs()).toEqual([
        [
          "split",
          "-s",
          "block:origin",
          "-b",
          "block:origin",
          "--split=right",
          "--ratio",
          "40",
          "--label",
          "reviewer-1",
          "-c",
          cwd,
          "--focus=true",
          "--",
          ...command,
        ],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("each opens a Thread outside any project (project null) as it opens any other", () =>
    Effect.gen(function* () {
      for (const name of ["float.sh", "float-minimized.sh", "tab-after-origin.sh", "split.sh"]) {
        const inAlpha = yield* layout(name, "block:origin", true);
        const loose = yield* layout(name, "block:origin", true, null);
        expect(loose.run).toEqual({ code: 0, stderr: "" });
        expect(loose.rex.argvs()).toEqual(inAlpha.rex.argvs());
        expect(loose.rex.inputs()).toEqual(inAlpha.rex.inputs());
      }
    }).pipe(Effect.scoped),
  );

  it.effect("each fails with a reason, and opens nothing, when there is no origin", () =>
    Effect.gen(function* () {
      for (const name of ["float.sh", "float-minimized.sh", "tab-after-origin.sh", "split.sh"]) {
        const { run, rex } = yield* layout(name, null, false);
        expect(run).toEqual({
          code: 1,
          stderr: "No origin: run regent attach in a Rex tab, or pass --rex-block.\n",
        });
        expect(rex.argvs()).toEqual([]);
      }
    }).pipe(Effect.scoped),
  );
});

const GUIDE_LAYOUTS = "~/.config/regent/layouts/";

/**
 * A config directory set up as the guide says: the example roles in `roles/`, and the example
 * hook scripts in `hooks/`. A role's layout is checked to exist, and the guide puts the layouts
 * in the live config directory, so here a role names them where the examples are.
 */
const install = (configDir: string, roles: ReadonlyArray<string>) => {
  for (const dir of ["roles", "hooks"]) {
    NodeFS.mkdirSync(NodePath.join(configDir, dir), { recursive: true });
  }
  for (const role of roles) {
    const toml = NodeFS.readFileSync(example("roles", `${role}.toml`), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(configDir, "roles", `${role}.toml`),
      toml.replaceAll(GUIDE_LAYOUTS, `${example("layouts")}/`),
    );
  }
  for (const hook of NodeFS.readdirSync(example("hooks"))) {
    const installed = NodePath.join(configDir, "hooks", hook);
    NodeFS.copyFileSync(example("hooks", hook), installed);
    NodeFS.chmodSync(installed, 0o755);
  }
};

/**
 * A directory with a `regent` that runs the CLI in this process against the daemon in `stateDir`,
 * as an installed regent would run it against the user's.
 */
const regentOnPath = (stateDir: string) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    yield* regentInProcess(makeCli({ root: dir, stateDir }), dir);
    return dir;
  });

/**
 * Runs hooks as real processes, with `bin`'s `regent` and the system's tools on their PATH, and
 * `env` on top of the daemon's environment.
 */
const processHooksWith =
  (bin: string, env: Record<string, string> = {}): HookRunner =>
  (run) =>
    processHookRunner({ ...run, env: { ...run.env, ...env, PATH: `${bin}:${SYSTEM_PATH}` } });

const roleLayout = (name: string) => example("layouts", name);

/** Runs `script` with a fake `regent` that gives `replies`, and a fake `rex`, on its PATH. */
const againstFakes = (
  script: string,
  replies: Record<string, FakeRegentReply>,
  options: ScriptOptions & { readonly cwds?: Record<string, string> } = {},
) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const regent = fakeRegent(dir, replies);
    const rex = fakeRex(dir, [], {}, { cwds: options.cwds ?? {} });
    const run = yield* runScript(script, `${dir}:${SYSTEM_PATH}`, options);
    return { run, regent, rex };
  });

describe("follow-parent.sh, against a fake regent", () => {
  const RUNNING = { id: "a-0", requestedBy: "human", origin: null, block: "block:parent" };
  /** The input a hook reads, for the child `t-1`, trimmed to what the recipe reads. */
  const input = (
    event: string,
    {
      parent = null,
      servedRequest = null,
      attach,
    }: {
      readonly parent?: { readonly attach: unknown } | null;
      readonly servedRequest?: string | null;
      readonly attach?: typeof RUNNING;
    } = {},
  ) =>
    JSON.stringify({
      version: 1,
      event,
      hook: "follow",
      thread: { id: "t-1", servedRequest },
      parent: parent === null ? null : { id: "t-0", ...parent },
      ...(attach === undefined ? {} : { attach }),
      depth: 0,
    }) + "\n";

  it.effect.each([
    {
      when: "pre-start, with the parent's TUI running",
      input: input("pre-start", { parent: { attach: { ...RUNNING, status: "running" } } }),
      does: "Attaches the child beside the parent",
      calls: ["attach t-1 --rex-block block:parent"],
    },
    {
      when: "pre-start, with the parent's TUI still opening",
      input: input("pre-start", { parent: { attach: { ...RUNNING, status: "opening" } } }),
      does: "does nothing",
      calls: [],
    },
    {
      when: "pre-start, with the parent headless",
      input: input("pre-start", { parent: { attach: null } }),
      does: "does nothing",
      calls: [],
    },
    {
      when: "pre-start, with no parent",
      input: input("pre-start"),
      does: "does nothing",
      calls: [],
    },
    {
      when: "post-parent-attach, with the child on its Request",
      input: input("post-parent-attach", { servedRequest: "r-1", attach: RUNNING }),
      does: "Attaches the child beside the parent",
      calls: ["attach t-1 --rex-block block:parent"],
    },
    {
      when: "post-parent-attach, with the child's Request answered",
      input: input("post-parent-attach", { attach: RUNNING }),
      does: "does nothing",
      calls: [],
    },
    {
      when: "post-parent-detach",
      input: input("post-parent-detach", { attach: RUNNING }),
      does: "Detaches the child",
      calls: ["detach t-1"],
    },
    {
      when: "post-request-end",
      input: input("post-request-end"),
      does: "Detaches the child",
      calls: ["detach t-1"],
    },
  ])("$does on $when", ({ input, calls }) =>
    Effect.gen(function* () {
      const { run, regent } = yield* againstFakes(
        example("hooks", "follow-parent.sh"),
        {},
        { input },
      );
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(regent.calls()).toEqual(calls);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { event: "post-parent-detach", detach: 2, code: 0 },
    { event: "post-request-end", detach: 2, code: 0 },
    { event: "post-parent-detach", detach: 1, code: 1 },
  ])("on $event, exits $code when detach exits $detach", ({ event, detach, code }) =>
    Effect.gen(function* () {
      const { run, regent } = yield* againstFakes(
        example("hooks", "follow-parent.sh"),
        { "detach t-1": { code: detach } },
        { input: input(event) },
      );
      expect(run.code).toBe(code);
      expect(regent.calls()).toEqual(["detach t-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails when its attach fails, so regent reports the hook", () =>
    Effect.gen(function* () {
      const { run } = yield* againstFakes(
        example("hooks", "follow-parent.sh"),
        { "attach t-1 --rex-block block:parent": { code: 1, stderr: "no such block\n" } },
        { input: input("pre-start", { parent: { attach: { ...RUNNING, status: "running" } } }) },
      );
      expect(run).toEqual({ code: 1, stdout: "", stderr: "no such block\n" });
    }).pipe(Effect.scoped),
  );
});

describe("archive-when-closed.sh, against a fake regent", () => {
  it.effect.each([
    { archive: 0, code: 0 },
    { archive: 2, code: 0 },
    { archive: 1, code: 1 },
  ])("exits $code when archive --if-idle exits $archive", ({ archive, code }) =>
    Effect.gen(function* () {
      const { run, regent } = yield* againstFakes(
        example("hooks", "archive-when-closed.sh"),
        { "archive --if-idle t-1": { code: archive } },
        { input: JSON.stringify({ event: "post-detach", thread: { id: "t-1" } }) + "\n" },
      );
      expect(run.code).toBe(code);
      expect(regent.calls()).toEqual(["archive --if-idle t-1"]);
    }).pipe(Effect.scoped),
  );
});

describe("settle-when-replied.sh, against a fake regent", () => {
  const input = (state: string) =>
    JSON.stringify({
      event: "post-request-end",
      thread: { id: "t-1" },
      request: { id: "r-1", state },
    }) + "\n";

  it.effect.each([
    { settle: 0, code: 0 },
    { settle: 2, code: 0 },
    { settle: 1, code: 1 },
  ])("on a Reply, exits $code when settle --if-idle exits $settle", ({ settle, code }) =>
    Effect.gen(function* () {
      const { run, regent } = yield* againstFakes(
        example("hooks", "settle-when-replied.sh"),
        { "settle --if-idle t-1": { code: settle } },
        { input: input("replied") },
      );
      expect(run.code).toBe(code);
      expect(regent.calls()).toEqual(["settle --if-idle t-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["failed", "cancelled"])("leaves the Thread live when its Request %s", (state) =>
    Effect.gen(function* () {
      const { run, regent } = yield* againstFakes(
        example("hooks", "settle-when-replied.sh"),
        {},
        { input: input(state) },
      );
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(regent.calls()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails on input it can't read, so regent reports the hook", () =>
    Effect.gen(function* () {
      const { run, regent } = yield* againstFakes(
        example("hooks", "settle-when-replied.sh"),
        {},
        { input: "not json\n" },
      );
      expect(run.code).not.toBe(0);
      expect(regent.calls()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("review-pr.sh, against a fake regent", () => {
  const NAME = "worker-review-widgets-7";
  const review = (
    state: string,
    previousState: string | null,
    replies: Record<string, FakeRegentReply> = {},
  ) =>
    againstFakes(
      example("hooks", "review-pr.sh"),
      { [`show alpha:${NAME}`]: { code: 1, stderr: "No such Thread." }, ...replies },
      {
        input: `${JSON.stringify({
          event: "post-pr-change",
          thread: { id: "t-1", name: "worker", project: "alpha" },
          pullRequest: {
            repo: "acme/widgets",
            number: 7,
            url: "https://github.com/acme/widgets/pull/7",
            state,
            previousState,
            headBranch: "worker",
            baseBranch: "main",
          },
        })}\n`,
      },
    );

  it.effect.each([null, "draft"])("starts a reviewer when it opens from %s", (previous) =>
    Effect.gen(function* () {
      const { run, regent } = yield* review("open", previous);
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(regent.argvs().slice(1)).toEqual([
        [
          "create",
          "--role",
          "reviewer",
          "--parent",
          "t-1",
          "--name",
          NAME,
          "Review pull request https://github.com/acme/widgets/pull/7. Its branch is worker; compare it with main.",
        ],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["draft", null],
    ["open", "closed"],
    ["merged", "open"],
    ["closed", "open"],
  ] as const)("starts none when it is %s after %s", ([state, previous]) =>
    Effect.gen(function* () {
      const { run, regent } = yield* review(state, previous);
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(regent.calls()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("a second run for one event starts no second reviewer", () =>
    Effect.gen(function* () {
      const { run, regent } = yield* review("open", null, { [`show alpha:${NAME}`]: {} });
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(regent.calls()).toEqual([`show alpha:${NAME}`]);
    }).pipe(Effect.scoped),
  );
});

describe("summarize-request.sh, against a fake claude and a fake regent", () => {
  const TASK = 'Ben wants a redesign.\n\nBuild "the" prototype: $(touch /nope) \\n.';
  const REPLY = JSON.stringify({ structured_output: { summary: "Build the prototype" } });
  /** Runs the script with a `claude` that records its call, prints `says`, and exits `code`. */
  const summarize = (
    request: Record<string, unknown>,
    claude: { readonly says: string; readonly code?: number },
  ) =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const regent = fakeRegent(dir);
      const log = (name: string) => NodePath.join(dir, name);
      NodeFS.writeFileSync(
        log("claude"),
        [
          "#!/bin/sh",
          `env > '${log("env")}'; pwd > '${log("cwd")}'; cat > '${log("stdin")}'`,
          `printf '%s\\n' "$@" > '${log("argv")}'`,
          `printf '%s' '${claude.says}'; exit ${claude.code ?? 0}`,
        ].join("\n"),
        { mode: 0o755 },
      );
      const run = yield* runScript(
        example("hooks", "summarize-request.sh"),
        `${dir}:${SYSTEM_PATH}`,
        {
          input: `${JSON.stringify({ event: "post-request-start", request })}\n`,
          env: { REGENT_HOOK_CREDENTIAL: "secret", REGENT_STATE_DIR: "/state", KEPT: "yes" },
          cwd: dir,
        },
      );
      const read = (name: string) =>
        NodeFS.existsSync(log(name)) ? NodeFS.readFileSync(log(name), "utf8") : undefined;
      return { run, calls: regent.calls(), read };
    });
  const request = { id: "r-1", kind: "create", summary: null, task: TASK };

  it.effect("gives claude the task and nothing of Regent's, then sets what it wrote", () =>
    Effect.gen(function* () {
      const { run, calls, read } = yield* summarize(request, { says: REPLY });
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(calls).toEqual(["summarize r-1 -"]);
      expect(read("stdin")).toBe(`<task>\n${TASK}\n</task>\n`);
      expect(read("cwd")).toBe("/\n");
      expect(read("env")).toContain("KEPT=yes");
      expect(read("env")).not.toContain("REGENT_");
      const argv = read("argv")!.split("\n");
      expect(argv.slice(0, 6)).toEqual(["-p", "--model", "haiku", "--safe-mode", "--tools", ""]);
      expect(argv).toContain("--strict-mcp-config");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { what: "one that has a summary", skipped: { ...request, summary: "Given" } },
    { what: "a question", skipped: { ...request, kind: "question" } },
  ])("asks no model about $what", ({ skipped }) =>
    Effect.gen(function* () {
      const { run, calls, read } = yield* summarize(skipped, { says: REPLY });
      expect(run.code).toBe(0);
      expect(calls).toEqual([]);
      expect(read("argv")).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { when: "claude fails", claude: { says: REPLY, code: 1 } },
    { when: "its reply has no summary", claude: { says: '{"result":"I cannot."}' } },
    { when: "its summary is no string", claude: { says: '{"structured_output":{"summary":[1]}}' } },
    { when: "its reply is not JSON", claude: { says: "API Error: 500" } },
  ])("fails and sets nothing when $when", ({ claude }) =>
    Effect.gen(function* () {
      const { run, calls } = yield* summarize(request, claude);
      expect(run.code).not.toBe(0);
      expect(calls).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("nudge-stalled.sh, against a fake regent", () => {
  /** A post-attention input for an item `item` of `kind` on t-1, about Request r-1 if `request`. */
  const input = (
    item: string,
    {
      kind = "request-stalled",
      parent = true,
      request = true,
    }: { kind?: string; parent?: boolean; request?: boolean } = {},
  ) =>
    JSON.stringify({
      version: 1,
      event: "post-attention",
      hook: "nudge",
      thread: { id: "t-1", name: "worker" },
      parent: parent ? { id: "t-0", name: "lead" } : null,
      attention: { id: item, kind },
      ...(request ? { request: { id: "r-1", state: "open" } } : {}),
      depth: 0,
    }) + "\n";

  /**
   * Runs the script once per input, with one fake regent and one state directory, and `env`
   * beside `HOME`. Returns each call's command and Thread.
   */
  const runAll = (inputs: ReadonlyArray<string>, env: Record<string, string> = {}) =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const regent = fakeRegent(dir);
      for (const line of inputs) {
        const run = yield* runScript(
          example("hooks", "nudge-stalled.sh"),
          `${dir}:${SYSTEM_PATH}`,
          {
            input: line,
            env: { HOME: dir, ...env },
          },
        );
        expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      }
      const calls = regent.calls();
      return { dir, calls, targets: calls.map((call) => call.split(" ").slice(0, 2)) };
    });

  it.effect("nudges the responder, then tells its parent, then does nothing more", () =>
    Effect.gen(function* () {
      const { targets } = yield* runAll([input("a-1"), input("a-2"), input("a-3")]);
      expect(targets).toEqual([
        ["send", "t-1"],
        ["send", "t-0"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("never resends the task, and keeps its record under HOME by default", () =>
    Effect.gen(function* () {
      const { dir, calls } = yield* runAll([input("a-1"), input("a-2")]);
      expect(calls[0]).toMatch(/^send t-1 Request r-1 has stalled: .* --mode queue$/);
      expect(calls[1]).toMatch(/^send t-0 Your child worker stalled again on Request r-1/);
      expect(
        NodeFS.readFileSync(
          NodePath.join(dir, ".local/state/regent-examples/nudge-stalled/r-1"),
          "utf8",
        ),
      ).toBe("escalate a-2\n");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps its record under XDG_STATE_HOME when it is set", () =>
    Effect.gen(function* () {
      const state = yield* tempStateDir;
      yield* runAll([input("a-1")], { XDG_STATE_HOME: state });
      expect(
        NodeFS.readFileSync(NodePath.join(state, "regent-examples/nudge-stalled/r-1"), "utf8"),
      ).toBe("nudge a-1\n");
    }).pipe(Effect.scoped),
  );

  it.effect("a second run for one item sends nothing more", () =>
    Effect.gen(function* () {
      const { targets } = yield* runAll([input("a-1"), input("a-1"), input("a-2"), input("a-2")]);
      expect(targets).toEqual([
        ["send", "t-1"],
        ["send", "t-0"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores any other item, and tells no one when there is no parent", () =>
    Effect.gen(function* () {
      const { targets } = yield* runAll([
        input("a-1", { kind: "wake-budget-spent", request: false }),
        input("a-2", { kind: "question-unanswered" }),
        input("a-3", { parent: false }),
        input("a-4", { parent: false }),
      ]);
      expect(targets).toEqual([["send", "t-1"]]);
    }).pipe(Effect.scoped),
  );

  it.effect("treats a silent turn serving the Request as a stall of it", () =>
    Effect.gen(function* () {
      const { calls, targets } = yield* runAll([
        input("a-1", { kind: "turn-silent" }),
        input("a-2", { kind: "turn-silent" }),
      ]);
      expect(targets).toEqual([
        ["send", "t-1"],
        ["send", "t-0"],
      ]);
      expect(calls[0]).toMatch(
        /^send t-1 Request r-1 has stalled: your turn has gone quiet\..* --mode steer$/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("counts both kinds of stall toward one Request's two messages", () =>
    Effect.gen(function* () {
      const { targets } = yield* runAll([
        input("a-1", { kind: "turn-silent" }),
        input("a-2"),
        input("a-3", { kind: "turn-silent" }),
      ]);
      expect(targets).toEqual([
        ["send", "t-1"],
        ["send", "t-0"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores a silent turn that serves no Request", () =>
    Effect.gen(function* () {
      const { targets } = yield* runAll([
        input("a-1", { kind: "turn-silent", request: false }),
        input("a-2", { kind: "turn-silent", request: false }),
      ]);
      expect(targets).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("a nudge that fails to send isn't counted, so the next stall nudges again", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const failing = NodePath.join(dir, "failing");
      NodeFS.mkdirSync(failing);
      NodeFS.writeFileSync(NodePath.join(failing, "regent"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      const failed = yield* runScript(
        example("hooks", "nudge-stalled.sh"),
        `${failing}:${SYSTEM_PATH}`,
        { input: input("a-1"), env: { HOME: dir } },
      );
      expect(failed.code).toBe(1);
      const regent = fakeRegent(dir);
      yield* runScript(example("hooks", "nudge-stalled.sh"), `${dir}:${SYSTEM_PATH}`, {
        input: input("a-2"),
        env: { HOME: dir },
      });
      expect(regent.calls().map((call) => call.split(" ").slice(0, 2))).toEqual([["send", "t-1"]]);
    }).pipe(Effect.scoped),
  );
});

describe("regent-create-in, against a fake regent", () => {
  const LIST = "list --project beta --json";
  const NEW = "create --project beta --name beta-main --no-parent --json";
  const threads = (...names: ReadonlyArray<string>) => ({
    threads: names.map((name, index) => ({ id: `t-${index}`, name })),
  });
  const createIn = (args: ReadonlyArray<string>, replies: Record<string, FakeRegentReply>) =>
    againstFakes(example("bin", "regent-create-in"), replies, { args });

  it.effect("Creates under beta-main when it exists, passing on the task and flags", () =>
    Effect.gen(function* () {
      const { run, regent } = yield* createIn(["beta", "Fix the bug.", "--json"], {
        [LIST]: { stdout: threads("beta-helper", "beta-main") },
        "create --parent t-1 Fix the bug. --json": { stdout: '{"status":"started"}' },
      });
      expect(run).toEqual({ code: 0, stdout: '{"status":"started"}', stderr: "" });
      expect(regent.calls()).toEqual([LIST, "create --parent t-1 Fix the bug. --json"]);
    }).pipe(Effect.scoped),
  );

  it.effect("creates beta-main first when the project has none", () =>
    Effect.gen(function* () {
      const { run, regent } = yield* createIn(["beta", "Fix the bug."], {
        [LIST]: { stdout: threads("beta-helper") },
        [NEW]: { stdout: { status: "started", thread: { id: "t-main", name: "beta-main" } } },
      });
      expect(run.code).toBe(0);
      expect(regent.calls()).toEqual([LIST, NEW, "create --parent t-main Fix the bug."]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { failing: LIST, calls: [LIST] },
    { failing: NEW, calls: [LIST, NEW] },
  ])("stops when $failing fails", ({ failing, calls }) =>
    Effect.gen(function* () {
      const { run, regent } = yield* createIn(["beta", "Fix the bug."], {
        [LIST]: { stdout: threads() },
        [failing]: { code: 1, stderr: "regent: failed\n" },
      });
      expect(run).toEqual({ code: 1, stdout: "", stderr: "regent: failed\n" });
      expect(regent.calls()).toEqual(calls);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses without a project and a task, and calls nothing", () =>
    Effect.gen(function* () {
      const { run, regent } = yield* createIn(["beta"], {});
      expect(run).toEqual({
        code: 1,
        stdout: "",
        stderr: "regent create-in: give a project and a task.\n",
      });
      expect(regent.calls()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("regent-advisor, against a fake regent", () => {
  const NEW = (block: string) => ["create", "--role", "advisor", "--attach", "--rex-block", block];

  it.effect.each([
    { given: "--rex-block", args: ["--rex-block", "block:a"], env: { REX_BLOCK: "block:b" } },
    { given: "REX_BLOCK", args: [], env: { REX_BLOCK: "block:a" } },
  ])("Attaches an Advisor over the block $given names, from that pane's cwd", ({ args, env }) =>
    Effect.gen(function* () {
      const pane = yield* tempStateDir;
      const { run, regent, rex } = yield* againstFakes(
        example("bin", "regent-advisor"),
        {},
        {
          args,
          env,
          cwds: { "block:a": pane },
          cwd: NodeOS.tmpdir(),
        },
      );
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(rex.argvs()).toEqual([["block", "call", "-s", "block:a", "-b", "block:a", "process"]]);
      expect(regent.argvs()).toEqual([NEW("block:a")]);
      expect(regent.cwds()).toEqual([pane]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses outside a Rex tab without --rex-block, and calls nothing", () =>
    Effect.gen(function* () {
      const { run, regent, rex } = yield* againstFakes(example("bin", "regent-advisor"), {});
      expect(run).toEqual({
        code: 1,
        stdout: "",
        stderr: "regent advisor: run it in a Rex tab, or pass --rex-block.\n",
      });
      expect(rex.argvs()).toEqual([]);
      expect(regent.calls()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the follow-the-parent recipe, end to end", () => {
  it.effect(
    "opens a new child beside its attached parent, and closes it when the parent closes",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* tempStateDir;
        const bin = yield* regentOnPath(stateDir);
        const fixture = yield* setupAttach({
          harness: "codex",
          root: yield* tempStateDir,
          stateDir,
          hookRunner: processHooksWith(bin),
        });
        const {
          wrapperFor,
          world: { regent, verbs, layout, drain },
        } = fixture;
        install(fixture.world.configDir, ["reviewer"]);

        // The user opens the implementor, which creates a reviewer.
        const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
          .thread;
        yield* verbs.human.attach({ thread: { ref: lead.id } });
        yield* layout.opened(1);
        const leadTui = wrapperFor(layout.opens[0]!.request);
        yield* leadTui.ready("block:lead");
        yield* leadTui.started;
        const review = single(
          yield* verbs.human.create({
            where: { project: "alpha" },
            task: "Review pull request 7.",
            role: "reviewer",
            parent: { ref: lead.id },
          }),
        );

        // pre-start opens it beside the implementor, through the role's layout, without focus.
        yield* layout.opened(2);
        expect(layout.opens).toHaveLength(2);
        expect(layout.opens[1]).toEqual({
          request: expect.objectContaining({
            thread: { id: review.thread.id, name: review.thread.name },
            origin: { block: "block:lead" },
            parent: { id: lead.id, name: "lead", block: "block:lead" },
            requestedBy: "hook:follow",
            focus: false,
          }),
          layout: [roleLayout("float-minimized.sh")],
        });
        const reviewTui = wrapperFor(layout.opens[1]!.request);
        yield* reviewTui.ready("block:review");
        yield* reviewTui.started;

        // The user closes the implementor: post-parent-detach closes the reviewer too.
        yield* leadTui.exited(0);
        yield* reviewTui.closed;
        yield* reviewTui.exited(129);
        yield* drain();
        expect((yield* regent.show(review.thread.id)).mode).toBe("headless");
        expect(yield* hookFailures(fixture)).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

describe("the nudge-a-stalled-Request recipe, end to end", () => {
  it.effect("nudges a stalled child once, tells its parent when it stalls again, then stops", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const bin = yield* regentOnPath(stateDir);
      const hookState = yield* tempStateDir;
      const fixture = yield* setupCreate({
        root: yield* tempStateDir,
        stateDir,
        hookRunner: processHooksWith(bin, { XDG_STATE_HOME: hookState }),
        config: '[hooks.post-attention]\nnudge = "hooks/nudge-stalled.sh"',
      });
      install(fixture.world.configDir, []);
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      })).thread;
      const leadProcess = yield* fixture.world.wake(fixture.world.pi, lead.id);
      yield* (yield* fixture.world.linkOf(leadProcess)).create({
        task: "Fix the login bug.",
        name: "worker",
      });
      yield* piTurn(leadProcess, "Created.");
      const worker = yield* fixture.regent.show("worker");
      /** Every prompt a Thread's pi processes were given, as an idle process exits. */
      const promptsOf = (threadId: string) =>
        fixture.world.pi.processes
          .filter((each) => each.spec.threadId === threadId)
          .flatMap((each) => each.prompts);
      /** The worker's newest turn is cut off with no Reply, so its Request stalls. */
      const stall = Effect.gen(function* () {
        yield* piTurn(
          yield* fixture.world.processOf(fixture.world.pi, worker.id),
          "Half.",
          "interrupted",
        );
        yield* fixture.world.drain({ advance: true });
      });

      // The first stall nudges the worker, without the task.
      yield* stall;
      expect(promptsOf(worker.id)).toHaveLength(2);
      expect(promptsOf(worker.id)[1]).toContain("has stalled");
      expect(promptsOf(worker.id)[1]).not.toContain("Fix the login bug.");

      // The second tells the lead instead.
      yield* stall;
      expect(promptsOf(worker.id)).toHaveLength(2);
      expect(promptsOf(lead.id)).toHaveLength(2);
      expect(promptsOf(lead.id)[1]).toContain("Your child worker stalled again");

      // The third tells no one: the item waits for the user.
      yield* piTurn(yield* fixture.world.processOf(fixture.world.pi, lead.id), "Noted.");
      yield* fixture.world.verbs.human.send({ to: { ref: worker.id }, body: "Go on." });
      yield* stall;
      expect(promptsOf(worker.id)).toHaveLength(3);
      expect(promptsOf(lead.id)).toHaveLength(2);
      const { items } = yield* fixture.world.query("attention.list", {});
      expect(items.map((item) => item.kind)).toContain("request-stalled");
      expect(items.filter((item) => item.kind === "hook-failed")).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the settle-when-replied recipe, end to end", () => {
  it.effect("settles a worker when it replies, and the lead's follow-up puts it back in play", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const bin = yield* regentOnPath(stateDir);
      const fixture = yield* setupCreate({
        root: yield* tempStateDir,
        stateDir,
        hookRunner: processHooksWith(bin),
        config: '[hooks.post-request-end]\nsettle = "hooks/settle-when-replied.sh"',
      });
      install(fixture.world.configDir, []);
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      })).thread;
      /** The lead's adapter, on whichever pi process now runs it. */
      const leadLink = Effect.gen(function* () {
        return yield* fixture.world.linkOf(
          yield* fixture.world.processOf(fixture.world.pi, lead.id),
        );
      });
      const settledAt = (name: string) =>
        fixture.regent.show(name).pipe(Effect.map((thread) => thread.settledAt ?? null));

      // The worker replies: its Request ends replied, and the recipe settles it.
      const leadProcess = yield* fixture.world.wake(fixture.world.pi, lead.id);
      yield* (yield* leadLink).create({ task: "Fix the login bug.", name: "worker" });
      yield* piTurn(leadProcess, "Created.");
      yield* fixture.world.drain();
      const worker = yield* fixture.regent.show("worker");
      yield* piTurn(yield* fixture.world.processOf(fixture.world.pi, worker.id), "Fixed.");
      yield* fixture.world.drain();
      expect(yield* settledAt("worker")).not.toBeNull();

      // The Reply wakes the lead, whose follow-up wakes the worker and puts it back in play.
      yield* (yield* leadLink).send({ to: "worker", body: "Add a test." });
      yield* piTurn(yield* fixture.world.processOf(fixture.world.pi, lead.id), "Asked.");
      yield* fixture.world.drain();
      expect(yield* settledAt("worker")).toBeNull();

      // A worker whose Request is cancelled stays live, for the user to see.
      yield* (yield* leadLink).create({ task: "Fix the logout bug.", name: "other" });
      yield* fixture.world.drain();
      const other = yield* fixture.regent.show("other");
      const open = (yield* fixture.regent.requests()).find(
        (request) => request.responderId === other.id,
      );
      yield* (yield* leadLink).cancel({ request_id: open!.id });
      yield* fixture.world.drain();
      expect(yield* settledAt("other")).toBeNull();
      expect(
        (yield* fixture.world.query("attention.list", {})).items.filter(
          (item) => item.kind === "hook-failed",
        ),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

/** Open `hook-failed` attention items. */
const hookFailures = (fixture: {
  readonly world: Effect.Success<ReturnType<typeof setupAttach>>["world"];
}) =>
  fixture.world.regent
    .attention()
    .pipe(Effect.map((items) => items.filter((item) => item.kind === "hook-failed")));

describe("the review-a-pull-request recipe, end to end", () => {
  it.effect("a worker that opens a pull request gets a reviewer, whose Reply wakes it", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const bin = yield* regentOnPath(stateDir);
      const { gh, fixture, worker, workerProcess, helperProcess } = yield* setupPullRequests({
        role: "worker",
        create: {
          root: yield* tempStateDir,
          stateDir,
          hookRunner: processHooksWith(bin),
          project: [
            "[roles.worker]",
            'harness = "pi"',
            '[roles.worker.hooks.post-pr-change]\nreview = "hooks/review-pr.sh"',
            "[roles.reviewer]",
            'harness = "pi"\nisolation = "shared"',
          ].join("\n"),
        },
      });
      install(fixture.world.configDir, []);
      const served = (yield* fixture.regent.show("worker")).servedRequest!;
      // Its helper is done, so only the review can hold its Reply.
      yield* piTurn(helperProcess, "Helped.");
      yield* fixture.world.drain();

      // It opens the pull request, hands the checks to regent_wait, and ends its turn.
      gh.set({ pulls: [{ number: 7 }] });
      const started = yield* (yield* fixture.world.linkOf(workerProcess)).wait({
        command: ["gh", "pr", "checks", "7", "--watch"],
      });
      yield* piTurn(workerProcess, "Opened #7.");
      yield* fixture.world.drain();
      const reviewer = yield* fixture.regent.show("worker-review-widgets-7");
      expect(reviewer).toMatchObject({ parent: worker.id, role: "reviewer" });
      const reviewerProcess = yield* fixture.world.processOf(fixture.world.pi, reviewer.id);
      expect(reviewerProcess.prompts[0]).toContain("https://github.com/acme/widgets/pull/7");

      // The wait held its Reply until the review did. Its helper's Reply started this turn.
      const endTurn = (text: string) =>
        Effect.gen(function* () {
          yield* piTurn(yield* fixture.world.processOf(fixture.world.pi, worker.id), text);
          yield* fixture.world.drain();
        });
      yield* endTurn("Noted.");
      yield* fixture.world.waits.end(field(started.text, "wait_id")!, { code: 0 });
      yield* fixture.world.drain();
      yield* endTurn("Checks passed.");
      expect((yield* fixture.regent.request(served.id)).state).toBe("open");
      yield* piTurn(reviewerProcess, "Nothing wrong.");
      yield* fixture.world.drain();
      const prompts = fixture.world.pi.processes
        .filter((each) => each.spec.threadId === worker.id)
        .flatMap((each) => each.prompts);
      expect(prompts.at(-1)).toContain("Nothing wrong.");
      yield* endTurn("Done.");
      expect((yield* fixture.regent.request(served.id)).state).toBe("replied");
      expect(yield* hookFailures(fixture)).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the example roles", () => {
  it.effect("load as they are, and regent hooks shows their hooks and what each would run", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      install(fixture.world.configDir, [
        "reviewer",
        "ui-check",
        "advisor",
        "implementor",
        "worker",
      ]);
      const { json } = makeCli({ root: fixture.alpha, stateDir: fixture.world.stateDir });
      const cli = (...args: ReadonlyArray<string>) =>
        json(args, { env: { REGENT_CONFIG_DIR: fixture.world.configDir }, cwd: fixture.alpha });

      const roles = yield* cli("roles");
      expect(roles.problems).toEqual([]);
      expect(roles.roles.map((role: { name: string }) => role.name)).toEqual([
        "advisor",
        "general",
        "implementor",
        "reviewer",
        "ui-check",
        "worker",
      ]);

      const script = (name: string) => NodePath.join(fixture.world.configDir, "hooks", name);
      const hooks = yield* cli("hooks");
      expect(hooks.problems).toEqual([]);
      expect(
        hooks.hooks.map((hook: { event: string; name: string; role: string; argv: unknown }) => [
          hook.role,
          hook.event,
          hook.name,
          hook.argv,
        ]),
      ).toEqual([
        ["reviewer", "pre-start", "follow", [script("follow-parent.sh")]],
        ["implementor", "post-request-end", "settle", [script("settle-when-replied.sh")]],
        ["reviewer", "post-request-end", "follow", [script("follow-parent.sh")]],
        ["worker", "post-pr-change", "review", [script("review-pr.sh")]],
        ["advisor", "post-detach", "archive", [script("archive-when-closed.sh")]],
        ["reviewer", "post-parent-attach", "follow", [script("follow-parent.sh")]],
        ["reviewer", "post-parent-detach", "follow", [script("follow-parent.sh")]],
      ]);

      // The guide's check: what pre-start would run for a reviewer, and the JSON it would read.
      const review = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "review-1",
        role: "reviewer",
      })).thread;
      const test = yield* cli("hooks", "test", "pre-start", review.id);
      expect(test.problems).toEqual([]);
      expect(test.hooks).toEqual([
        expect.objectContaining({
          name: "follow",
          argv: [script("follow-parent.sh")],
          input: expect.objectContaining({
            event: "pre-start",
            thread: expect.objectContaining({ id: review.id, harness: "codex" }),
            parent: null,
          }),
        }),
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("the Codex fan-out", () => {
  it.effect("the guide's regent create starts one headless ui-check child per task", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ harness: "codex" });
      install(fixture.world.configDir, ["ui-check"]);
      const { json } = makeCli({ root: fixture.alpha, stateDir: fixture.world.stateDir });
      yield* json(
        [
          "create",
          "--role",
          "ui-check",
          "Check the new login form at http://localhost:3000/login.",
          "Check the settings page at http://localhost:3000/settings.",
        ],
        { env: { REGENT_CONFIG_DIR: fixture.world.configDir }, cwd: fixture.alpha },
      );
      yield* fixture.world.drain();
      expect(fixture.fake.processes).toHaveLength(2);
      const listed = yield* fixture.world.query("thread.list", { all: true });
      const checks = listed.threads.filter(
        (thread: { role: string | null }) => thread.role === "ui-check",
      );
      expect(
        checks.map((thread: { harness: string; mode: string }) => [thread.harness, thread.mode]),
      ).toEqual([
        ["codex", "headless"],
        ["codex", "headless"],
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("the Advisor", () => {
  it.effect(
    "regent-advisor floats a new Advisor over the given block, and closing it archives it",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* tempStateDir;
        const bin = yield* regentOnPath(stateDir);
        const fixture = yield* setupAttach({
          harness: "claude",
          root: yield* tempStateDir,
          stateDir,
          hookRunner: processHooksWith(bin),
        });
        const {
          wrapperFor,
          world: { regent, layout, drain },
        } = fixture;
        install(fixture.world.configDir, ["advisor"]);
        const rexDir = yield* tempStateDir;
        fakeRex(rexDir, [], {}, { cwds: { "block:focused": fixture.alpha } });

        // The Rex action runs it outside any project, with the pane the user was in.
        const run = yield* runScript(
          example("bin", "regent-advisor"),
          [bin, rexDir, SYSTEM_PATH].join(":"),
          {
            args: ["--rex-block", "block:focused"],
            env: { REGENT_CONFIG_DIR: fixture.world.configDir },
            cwd: NodeOS.tmpdir(),
          },
        );
        expect(run.stderr).toBe("");
        expect(run.code).toBe(0);
        yield* layout.opened(1);
        expect(layout.opens).toHaveLength(1);
        const open = layout.opens[0]!;
        expect(open).toEqual({
          request: expect.objectContaining({
            project: expect.objectContaining({ name: "alpha" }),
            origin: { block: "block:focused" },
            parent: null,
            requestedBy: "human",
            focus: true,
          }),
          layout: [roleLayout("float.sh")],
        });
        const advisor = open.request.thread.id;
        expect((yield* regent.show(advisor)).role).toBe("advisor");

        // The user talks to it, then closes it: its post-detach hook archives it.
        const tui = wrapperFor(open.request);
        yield* tui.ready("block:advisor");
        yield* tui.started;
        yield* tui.exited(0);
        yield* drain();
        expect((yield* regent.show(advisor)).archivedAt).not.toBeNull();
        expect(yield* hookFailures(fixture)).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

describe("work in another project", () => {
  const BETA = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-beta"\n`;

  /** The variable a harness names its session with in its model's shells (#234). */
  const sessionVariable = (harness: string) =>
    BUILT_IN_HARNESSES.find((definition) => definition.name === harness)!.shellSession!.proof;

  it.effect(
    "regent-create-in, from an agent's shell, creates beta-main once and creates under it",
    () =>
      Effect.gen(function* () {
        const role = NodeFS.readFileSync(example("roles", "implementor.toml"), "utf8");
        const fixture = yield* setupCreate({
          projects: { beta: BETA },
          roles: { implementor: role },
        });
        const bin = yield* regentOnPath(fixture.world.stateDir);

        // The implementor role tells its agent to use the script.
        expect(role).toContain("regent create-in <project>");
        const impl = (yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          name: "impl",
          role: "implementor",
          overrides: { harness: "claude", model: "claude-haiku-5-5" },
        })).thread;
        const implProcess = yield* fixture.world.wake(fixture.world.claude, impl.id);
        const shell = {
          REGENT_CONFIG_DIR: fixture.world.configDir,
          REGENT_THREAD: implProcess.spec.env["REGENT_THREAD"]!,
          REGENT_TOKEN: implProcess.spec.env["REGENT_TOKEN"]!,
          [sessionVariable("claude")]: implProcess.sessionRef,
        };
        const createIn = (task: string) =>
          runScript(example("bin", "regent-create-in"), `${bin}:${SYSTEM_PATH}`, {
            args: ["beta", task, "--json"],
            env: shell,
            cwd: fixture.alpha,
          }).pipe(
            Effect.map((run) => {
              expect(run.stderr).toBe("");
              expect(run.code).toBe(0);
              return JSON.parse(run.stdout);
            }),
          );
        const betaThreads = () =>
          fixture.world
            .query("thread.list", { project: "beta" })
            .pipe(Effect.map((list) => list.threads.map((thread) => thread.name).sort()));
        // No beta-main yet: the script creates it, then creates under it.
        const first = yield* createIn("Fix the bug.");
        const main = yield* fixture.world.query("thread.show", {
          project: "beta",
          ref: "beta-main",
        });
        // regent create in another project takes that project's defaults: beta's pi.
        expect(main).toMatchObject({
          project: "beta",
          creator: impl.id,
          harness: "pi",
          model: "openai-codex/gpt-6.2-beta",
        });
        expect(first).toMatchObject({
          status: "started",
          thread: { project: "beta", parent: main.id, creator: impl.id },
        });

        // Next time it finds beta-main, and creates only the child.
        const second = yield* createIn("Add a test.");
        expect(second.thread).toMatchObject({ parent: main.id, creator: impl.id });
        expect(yield* betaThreads()).toEqual(["beta-main", "general-1", "general-2"]);

        // The child's Reply wakes beta-main, with the notice of who created the child.
        const child = yield* fixture.world.processOf(fixture.world.pi, first.thread.id);
        expect(child.prompts).toHaveLength(1);
        yield* piTurn(child, "Fixed.");
        const mainProcess = yield* fixture.world.processOf(fixture.world.pi, main.id);
        expect(mainProcess.prompts).toHaveLength(1);
        expect(mainProcess.prompts[0]).toContain("Fixed.");
        expect(mainProcess.prompts[0]).toContain(`Thread "impl" in project "alpha" created`);
      }).pipe(Effect.scoped),
  );
});
