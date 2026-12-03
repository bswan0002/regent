/**
 * The workflow guide's examples (#168), run as the guide ships them from `docs/user/examples`, so
 * they can't drift from the regent they document. The Layout scripts run against a fake `rex`
 * (`defaultLayout.live.test.ts` and `workflowGuide.live.test.ts` cover real Rex). The Hook
 * recipes and `regent-advisor` run as real processes that call the real `regent` CLI back, against
 * an in-process Daemon whose fake Layout executor records each Layout request.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the example scripts as processes and installs them in a config directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type { PeekEvent } from "../src/headless/operations.ts";
import { BUILT_IN_HARNESSES } from "../src/harness/builtIn.ts";
import { type HookRunner, processHookRunner } from "../src/hooks/HookRunner.ts";
import { setupAttach } from "./attachFixture.ts";
import { BIN, runCli } from "./cliProcess.ts";
import { piTurn, setupDelegate, single } from "./delegateFixture.ts";
import { fakeRex } from "./fakeRex.ts";
import { tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const EXAMPLES = NodePath.resolve(import.meta.dirname, "../docs/user/examples");
const example = (...path: ReadonlyArray<string>) => NodePath.join(EXAMPLES, ...path);
const TEST_PATH = process.env["PATH"] ?? "";

interface ScriptRun {
  readonly code: number | null;
  readonly stderr: string;
}

/** Runs an example script with `input` on stdin and `PATH` as given, as a Layout or Hook runs. */
const runScript = (script: string, input: string, path: string) =>
  Effect.promise(
    () =>
      new Promise<ScriptRun>((resolve, reject) => {
        const child = NodeChildProcess.spawn(script, [], {
          env: { ...process.env, PATH: path },
          stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stderr }));
        child.stdin.end(input);
      }),
  );

describe("the example Layout scripts", () => {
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
      const run = yield* runScript(
        example("layouts", name),
        request(origin, focus, project),
        `${dir}:/usr/bin:/bin`,
      );
      return { run, rex };
    });

  /** The floating layer a float Layout asks for. It passes no PATH: regent gives the TUI one (#220). */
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

  it.effect("float.sh floats the TUI over the Origin's tab, focused when the request says", () =>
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

  it.effect("float-minimized.sh floats it over the Origin's tab, then minimizes it", () =>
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

  it.effect("tab-after-origin.sh opens a tab in the Origin's session, right after its tab", () =>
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

  it.effect("split.sh splits the Origin, putting the TUI on its right", () =>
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

  it.effect("each opens a Thread outside any Project (project null) as it opens any other", () =>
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

  it.effect("each fails with a reason, and opens nothing, when there is no Origin", () =>
    Effect.gen(function* () {
      for (const name of ["float.sh", "float-minimized.sh", "tab-after-origin.sh", "split.sh"]) {
        const { run, rex } = yield* layout(name, null, false);
        expect(run).toEqual({
          code: 1,
          stderr: "No Origin: run regent attach in a Rex tab, or pass --rex-block.\n",
        });
        expect(rex.argvs()).toEqual([]);
      }
    }).pipe(Effect.scoped),
  );
});

const GUIDE_LAYOUTS = "~/.config/regent/layouts/";

/**
 * A config directory set up as the guide says: the example Roles in `roles/`, and the example
 * Hook scripts in `hooks/`. A Role's Layout is checked to exist, and the guide puts the Layouts
 * in the live config directory, so here a Role names them where the examples are.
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

/** A directory with a `regent` that runs this checkout's CLI, as an installed regent would. */
const regentOnPath = Effect.gen(function* () {
  const dir = yield* tempStateDir;
  NodeFS.writeFileSync(
    NodePath.join(dir, "regent"),
    `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`,
    { mode: 0o755 },
  );
  return dir;
});

/** Runs Hooks as real processes, with `bin`'s `regent` on their PATH. */
const processHooksWith =
  (bin: string): HookRunner =>
  (run) =>
    processHookRunner({ ...run, env: { ...run.env, PATH: `${bin}:${run.env["PATH"] ?? ""}` } });

const roleLayout = (name: string) => example("layouts", name);

describe("the follow-the-Parent recipe, as the reviewer Role's Hooks", () => {
  it.effect.each(["claude", "codex", "pi"] as const)(
    "opens a new %s Child beside its Attached Parent, and closes it when the Parent closes",
    (harness) =>
      Effect.gen(function* () {
        const bin = yield* regentOnPath;
        const fixture = yield* setupAttach({ harness, hookRunner: processHooksWith(bin) });
        const { regent, verbs, layout, wrapperFor, drain } = fixture;
        install(fixture.configDir, ["reviewer"]);

        // Ben opens the implementor, which Delegates a review.
        const lead = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "lead" }))
          .thread;
        yield* verbs.ben.attach({ thread: { ref: lead.id } });
        yield* layout.opened(1);
        const leadTui = wrapperFor(layout.opens[0]!.request);
        yield* leadTui.ready("block:lead");
        yield* leadTui.started;
        const review = single(
          (yield* verbs.ben.delegate({
            where: { project: "alpha" },
            task: "Review pull request 7.",
            role: "reviewer",
            overrides: { harness },
            parent: { ref: lead.id },
          })).delegated,
        );

        // pre-start opens it beside the implementor, through the Role's Layout, without focus.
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

        // Ben closes the implementor: post-parent-detach closes the reviewer too.
        yield* leadTui.exited(0);
        expect(yield* reviewTui.instruction).toEqual({ instruction: "close" });
        yield* reviewTui.exited(129);
        yield* drain();
        expect((yield* regent.show(review.thread.id)).mode).toBe("headless");
        expect(yield* hookFailures(fixture)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "opens a pi Child still on its Request when the Parent opens, and closes it when the Request ends",
    () =>
      Effect.gen(function* () {
        const bin = yield* regentOnPath;
        const fixture = yield* setupAttach({
          holdInterrupts: true,
          hookRunner: processHooksWith(bin),
        });
        const { fake, layout, regent, verbs, idleThread, attachRunning, wrapperFor, drain } =
          fixture;
        install(fixture.configDir, ["reviewer"]);

        // The implementor is Headless when it Delegates, so pre-start leaves the reviewer Headless.
        const { thread: lead } = yield* idleThread;
        const review = single(
          (yield* verbs.ben.delegate({
            where: { project: "alpha" },
            task: "Review pull request 7.",
            role: "reviewer",
            overrides: { harness: "pi" },
            parent: { ref: lead.id },
          })).delegated,
        );
        const reviewProcess = yield* fixture.processOf(fake, review.thread.id);
        yield* reviewProcess.startTurn;
        yield* reviewProcess.handled;
        yield* drain();
        expect((yield* regent.show(review.thread.id)).servedRequest).not.toBeNull();

        // Ben opens the implementor: post-parent-attach opens the reviewer beside it, once its
        // Headless turn reaches a tool boundary. The Hook's `regent attach` waits for that
        // boundary, so the test waits for the peek stream's event, not for a drain.
        const awaitingBoundary = yield* regent.peek(review.thread.id).pipe(
          Stream.filter(
            (event: PeekEvent) => "kind" in event && event.kind === "awaiting-tool-boundary",
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* attachRunning(lead.id);
        yield* Fiber.join(awaitingBoundary);
        yield* reviewProcess.activity({ kind: "tool-ended", tool: "bash", isError: false });
        yield* waitFor(() => reviewProcess.interrupts === 1);
        yield* reviewProcess.endTurn("interrupted", "Halfway through.");
        yield* reviewProcess.ackInterrupt;
        yield* layout.opened(2);
        expect(layout.opens).toHaveLength(2);
        expect(layout.opens[1]).toEqual({
          request: expect.objectContaining({
            thread: { id: review.thread.id, name: review.thread.name },
            origin: { block: "block:test" },
            parent: { id: lead.id, name: lead.name, block: "block:test" },
            requestedBy: "hook:follow",
            focus: false,
          }),
          layout: [roleLayout("float-minimized.sh")],
        });
        const reviewTui = wrapperFor(layout.opens[1]!.request);
        const tui = yield* reviewTui.ready("block:review");
        yield* reviewTui.started;

        // The reviewer finishes in its TUI and Replies: post-request-end closes it.
        const pi = fixture.loadExtension(reviewTui.env, tui.args[1]!);
        yield* pi.emit("session_start", { reason: "startup" });
        yield* waitOutsideDaemon(
          "the pi extension reads the delivery the Daemon pushed over its Adapter's socket",
          () => pi.sent.length === 1,
        );
        yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
        yield* pi.settles();
        expect(yield* reviewTui.instruction).toEqual({ instruction: "close" });
        yield* reviewTui.exited(129);
        yield* drain();
        expect((yield* regent.show(review.thread.id)).mode).toBe("headless");
        expect((yield* regent.show(lead.id)).attach?.status).toBe("running");
        expect(yield* hookFailures(fixture)).toEqual([]);
      }).pipe(Effect.scoped),
  );
  it.effect(
    "leaves open a reviewer Ben opened himself when the Parent closes: detach's exit 2",
    () =>
      Effect.gen(function* () {
        const bin = yield* regentOnPath;
        const fixture = yield* setupAttach({ hookRunner: processHooksWith(bin) });
        const { fake, layout, regent, verbs, idleThread, attachRunning, wrapperFor, drain } =
          fixture;
        install(fixture.configDir, ["reviewer"]);
        const { thread: lead } = yield* idleThread;

        // The implementor is Headless when it Delegates, so the reviewer runs Headless, and has
        // Replied by the time Ben opens the implementor.
        const review = single(
          (yield* verbs.ben.delegate({
            where: { project: "alpha" },
            task: "Review pull request 7.",
            role: "reviewer",
            overrides: { harness: "pi" },
            parent: { ref: lead.id },
          })).delegated,
        );
        const reviewProcess = yield* fixture.processOf(fake, review.thread.id);
        yield* reviewProcess.startTurn;
        yield* reviewProcess.endTurn("completed", "Found nothing.");
        yield* reviewProcess.handled;
        yield* drain();
        expect((yield* regent.show(review.thread.id)).servedRequest).toBeNull();
        const leadTui = yield* attachRunning(lead.id);

        // Ben opens the reviewer himself; then he closes the implementor.
        yield* verbs.ben.attach({ thread: { ref: review.thread.id } });
        yield* layout.opened(2);
        expect(layout.opens).toHaveLength(2);
        expect(layout.opens[1]!.request.requestedBy).toBe("ben");
        const reviewTui = wrapperFor(layout.opens[1]!.request);
        yield* reviewTui.ready("block:review");
        yield* reviewTui.started;
        yield* leadTui.wrapper.exited(0);

        // post-parent-detach's detach exits 2, which the recipe accepts: the pane stays open.
        yield* drain();
        const shown = yield* regent.show(review.thread.id);
        expect(
          shown.recentHookRuns.some(
            (run: { event: string; outcome: string }) =>
              run.event === "post-parent-detach" && run.outcome === "succeeded",
          ),
        ).toBe(true);
        expect(shown.attach?.status).toBe("running");
        expect(yield* hookFailures(fixture)).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

/** Open `hook-failed` Attention items. */
const hookFailures = (fixture: Effect.Success<ReturnType<typeof setupAttach>>) =>
  fixture.regent.attention.pipe(
    Effect.map((items) => items.filter((item) => item.kind === "hook-failed")),
  );

describe("the example Roles", () => {
  it.effect("load as they are, and regent hooks shows their Hooks and what each would run", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      install(fixture.configDir, ["reviewer", "ui-check", "advisor", "implementor"]);
      const env = { REGENT_STATE_DIR: fixture.dirs.stateDir, REGENT_CONFIG_DIR: fixture.configDir };
      const cli = (...args: ReadonlyArray<string>) =>
        Effect.promise(() => runCli([...args, "--json"], env, fixture.alpha)).pipe(
          Effect.map((run) => {
            expect(run).toMatchObject({ code: 0, stderr: "" });
            return JSON.parse(run.stdout);
          }),
        );

      const roles = yield* cli("roles");
      expect(roles.problems).toEqual([]);
      expect(roles.roles.map((role: { name: string }) => role.name)).toEqual([
        "advisor",
        "general",
        "implementor",
        "reviewer",
        "ui-check",
      ]);

      const script = (name: string) => NodePath.join(fixture.configDir, "hooks", name);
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
        ["reviewer", "post-request-end", "follow", [script("follow-parent.sh")]],
        ["advisor", "post-detach", "archive", [script("archive-when-closed.sh")]],
        ["reviewer", "post-parent-attach", "follow", [script("follow-parent.sh")]],
        ["reviewer", "post-parent-detach", "follow", [script("follow-parent.sh")]],
      ]);

      // The guide's check: what pre-start would run for a reviewer, and the JSON it would read.
      const review = (yield* fixture.verbs.ben.create({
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
  it.effect("the guide's regent delegate starts one Headless ui-check Child per task", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ harness: "codex" });
      install(fixture.configDir, ["ui-check"]);
      const run = yield* Effect.promise(() =>
        runCli(
          [
            "delegate",
            "--role",
            "ui-check",
            "Check the new login form at http://localhost:3000/login.",
            "Check the settings page at http://localhost:3000/settings.",
            "--json",
          ],
          { REGENT_STATE_DIR: fixture.dirs.stateDir, REGENT_CONFIG_DIR: fixture.configDir },
          fixture.alpha,
        ),
      );
      expect(run).toMatchObject({ code: 0, stderr: "" });
      yield* fixture.drain();
      expect(fixture.fake.processes).toHaveLength(2);
      const listed = yield* fixture.regent.query("thread.list", { all: true });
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
    "regent advisor floats a new Advisor over the given block, and closing it archives it",
    () =>
      Effect.gen(function* () {
        const bin = yield* regentOnPath;
        const fixture = yield* setupAttach({
          harness: "claude",
          hookRunner: processHooksWith(bin),
        });
        const { regent, layout, wrapperFor, drain } = fixture;
        install(fixture.configDir, ["advisor"]);
        const rexDir = yield* tempStateDir;
        const rex = fakeRex(rexDir, [], {}, { cwds: { "block:focused": fixture.alpha } });

        // The Rex action runs it outside any Project, with the pane Ben was in.
        const run = yield* Effect.promise(() =>
          runCli(
            ["advisor", "--rex-block", "block:focused"],
            {
              PATH: [bin, rexDir, example("bin"), TEST_PATH].join(":"),
              REGENT_STATE_DIR: fixture.dirs.stateDir,
              REGENT_CONFIG_DIR: fixture.configDir,
              REX_BLOCK: "",
            },
            NodeOS.tmpdir(),
          ),
        );
        expect(run.stderr).toBe("");
        expect(run.code).toBe(0);
        expect(rex.argvs()).toEqual([
          ["block", "call", "-s", "block:focused", "-b", "block:focused", "process"],
        ]);
        yield* layout.opened(1);
        expect(layout.opens).toHaveLength(1);
        const open = layout.opens[0]!;
        expect(open).toEqual({
          request: expect.objectContaining({
            project: expect.objectContaining({ name: "alpha" }),
            origin: { block: "block:focused" },
            parent: null,
            requestedBy: "ben",
            focus: true,
          }),
          layout: [roleLayout("float.sh")],
        });
        const advisor = open.request.thread.id;
        expect((yield* regent.show(advisor)).role).toBe("advisor");

        // Ben talks to it, then closes it: its post-detach Hook archives it.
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

describe("work in another Project", () => {
  const BETA = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-beta"\n`;

  /** The variable a Harness names its session with in its model's shells (#234). */
  const sessionVariable = (harness: string) =>
    BUILT_IN_HARNESSES.find((definition) => definition.name === harness)!.shellSession!.proof;
  const MODEL = { claude: "claude-haiku-5-5", pi: "openai-codex/gpt-6.2-sol", codex: "gpt-6-luna" };

  it.effect.each(["claude", "pi", "codex"] as const)(
    "regent delegate-to, from a %s agent's shell, creates beta-main once and Delegates under it",
    (harness) =>
      Effect.gen(function* () {
        const bin = yield* regentOnPath;
        const role = NodeFS.readFileSync(example("roles", "implementor.toml"), "utf8");
        const fixture = yield* setupDelegate({
          projects: { beta: BETA },
          roles: { implementor: role },
        });

        // The implementor Role tells its agent to use the script.
        expect(role).toContain("regent delegate-to <project>");
        const impl = yield* fixture.dispatch("thread.create", {
          project: "alpha",
          name: "impl",
          role: "implementor",
          harness,
          model: MODEL[harness],
        });
        expect(impl.harness).toBe(harness);
        const implProcess = yield* fixture.wake(fixture[harness], impl.id);
        const shell = {
          PATH: [bin, example("bin"), TEST_PATH].join(":"),
          REGENT_STATE_DIR: fixture.stateDir,
          REGENT_CONFIG_DIR: fixture.configDir,
          REGENT_THREAD: implProcess.spec.env["REGENT_THREAD"]!,
          REGENT_TOKEN: implProcess.spec.env["REGENT_TOKEN"]!,
          [sessionVariable(harness)]: implProcess.sessionRef,
        };
        const delegateTo = (task: string) =>
          Effect.promise(() =>
            runCli(["delegate-to", "beta", task, "--json"], shell, fixture.alpha),
          ).pipe(
            Effect.map((run) => {
              expect(run.stderr).toBe("");
              expect(run.code).toBe(0);
              return JSON.parse(run.stdout);
            }),
          );
        const betaThreads = () =>
          fixture
            .query("thread.list", { project: "beta" })
            .pipe(Effect.map((list) => list.threads.map((thread) => thread.name).sort()));
        // No beta-main yet: the script creates it, then Delegates under it.
        const first = yield* delegateTo("Fix the bug.");
        const main = yield* fixture.query("thread.show", { project: "beta", ref: "beta-main" });
        // regent new in another Project takes that Project's defaults: beta's pi.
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

        // Next time it finds beta-main, and creates only the Child.
        const second = yield* delegateTo("Add a test.");
        expect(second.thread).toMatchObject({ parent: main.id, creator: impl.id });
        expect(yield* betaThreads()).toEqual(["beta-main", "general-1", "general-2"]);

        // The Child's Reply Wakes beta-main, with the notice of who created the Child.
        const child = yield* fixture.processOf(fixture.pi, first.thread.id);
        expect(child.prompts).toHaveLength(1);
        yield* piTurn(child, "Fixed.");
        const mainProcess = yield* fixture.processOf(fixture.pi, main.id);
        expect(mainProcess.prompts).toHaveLength(1);
        expect(mainProcess.prompts[0]).toContain("Fixed.");
        expect(mainProcess.prompts[0]).toContain(`Thread "impl" in Project "alpha" created`);

        // The shell of a Harness started inside the agent's: one of the same kind names its own
        // session, which the Daemon refuses; one of another kind leaves the agent's session
        // beside its own, which the CLI refuses. Neither falls back to the human.
        const send = (env: Record<string, string>) =>
          Effect.promise(() =>
            runCli(["send", "beta/beta-main", "hi", "--json"], { ...shell, ...env }, fixture.alpha),
          ).pipe(
            Effect.map((run) => {
              expect(run.code).toBe(1);
              return String(JSON.parse(run.stdout).error.message);
            }),
          );
        expect(yield* send({ [sessionVariable(harness)]: "nested-session" })).toContain(
          "cannot act for that agent's Thread",
        );
        const other = harness === "pi" ? "codex" : "pi";
        expect(yield* send({ [sessionVariable(other)]: "nested-session" })).toContain(
          "started inside another",
        );
      }).pipe(Effect.scoped),
  );
});
