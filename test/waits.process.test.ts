/**
 * Waits as real processes (#713): the process runner starts the command detached in its own
 * process group, with its output in the log file and its exit status in the status file, and the
 * daemon wakes the Thread when it exits. `waits.test.ts` covers the rest with the fake runner.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads the wait's files and the command's process group.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import {
  makeProcessWaitRunner,
  type ProcessWaitRunnerOptions,
  type WaitEnd,
  type WaitHandle,
  waitFiles,
} from "../src/waits/WaitRunner.ts";
import { field, setupDelegate } from "./delegateFixture.ts";
import { tempStateDir } from "./harness.ts";
import { readOutsideDaemon, waitOutsideDaemon } from "./realWait.ts";

const PATH_ONLY = { PATH: "/bin:/usr/bin" };

/** Starts `argv` with a fresh runner in a scratch directory, and watches it to its end. */
const startIn = (argv: ReadonlyArray<string>, options?: ProcessWaitRunnerOptions) =>
  Effect.gen(function* () {
    const scratch = yield* tempStateDir;
    const dir = NodePath.join(scratch, "waits", "wait-1");
    const runner = makeProcessWaitRunner(options);
    const spawn = { waitId: "wait-1", argv, cwd: scratch, env: PATH_ONLY, dir };
    const { pid } = yield* runner.start(spawn);
    const ended = yield* Deferred.make<WaitEnd>();
    const watching = yield* runner
      .watch({ waitId: "wait-1", pid, dir }, (end) =>
        Deferred.succeed(ended, end).pipe(Effect.asVoid),
      )
      .pipe(Effect.forkScoped);
    return { runner, spawn, pid, files: waitFiles(dir), scratch, ended, watching };
  });

/** The process group a pid leads or belongs to, from `ps`. */
const groupOf = (pid: number) =>
  Number.parseInt(
    NodeChildProcess.execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim(),
    10,
  );

/** Whether `pid` is a live process, as the runner asks. */
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A command that runs until the file `go` exists, then says so and exits 0. */
const untilGo = (go: string) => [
  "sh",
  "-c",
  'while [ ! -e "$0" ]; do sleep 0.05; done; echo finished',
  go,
];

/** Watches a wait with a runner that never spawned it, as a restarted daemon does. */
const watchAfresh = (wait: WaitHandle) =>
  Effect.gen(function* () {
    const ended = yield* Deferred.make<WaitEnd>();
    yield* makeProcessWaitRunner()
      .watch(wait, (end) => Deferred.succeed(ended, end).pipe(Effect.asVoid))
      .pipe(Effect.forkScoped);
    return ended;
  });

/** Kills the wait's group at cleanup, unless its wrapper recorded an end and its pid may be reused. */
const killUnlessEnded = (pid: number, dir: string) =>
  Effect.suspend(() => (NodeFS.existsSync(waitFiles(dir).status) ? Effect.void : killGroup(pid)));

const killGroup = (pid: number) =>
  Effect.sync(() => {
    try {
      // Only the group of the pid this test's runner spawned.
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });

describe("the wait process runner", () => {
  it.effect("writes the command's output to the log, and its exit status to the status file", () =>
    Effect.gen(function* () {
      const started = yield* startIn(["sh", "-c", "pwd; echo to-stderr >&2; exit 3"]);
      const end = yield* Deferred.await(started.ended);

      expect(end.ending).toEqual({ kind: "exited", code: 3 });
      const cwd = NodeFS.realpathSync(started.scratch);
      expect(end.tail).toBe(`${cwd}\nto-stderr`);
      expect(NodeFS.readFileSync(started.files.log, "utf8")).toBe(`${cwd}\nto-stderr\n`);
      expect(NodeFS.readFileSync(started.files.status, "utf8")).toBe("3\n");
      expect(NodeFS.readFileSync(started.files.pid, "utf8")).toBe(String(started.pid));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps only the last 20 lines of output in the tail", () =>
    Effect.gen(function* () {
      const started = yield* startIn([
        "sh",
        "-c",
        "i=1; while [ $i -le 30 ]; do echo line $i; i=$((i+1)); done",
      ]);
      const end = yield* Deferred.await(started.ended);
      const lines = end.tail.split("\n");
      expect(lines).toHaveLength(20);
      expect(lines[0]).toBe("line 11");
      expect(lines.at(-1)).toBe("line 30");
    }).pipe(Effect.scoped),
  );

  it.effect("runs a shell builtin as a program, so its exit is still recorded", () =>
    Effect.gen(function* () {
      const started = yield* startIn(["exit", "7"]);
      const end = yield* Deferred.await(started.ended);
      expect(end.ending).toEqual({ kind: "exited", code: 127 });
      expect(end.tail).toContain("exit");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the end of one line longer than the tail reads", () =>
    Effect.gen(function* () {
      const started = yield* startIn(["sh", "-c", "head -c 40000 /dev/zero | tr '\\0' x"]);
      const end = yield* Deferred.await(started.ended);
      expect(end.tail).toMatch(/^x+$/);
    }).pipe(Effect.scoped),
  );

  it.effect("runs the command detached, in a process group of its own", () =>
    Effect.gen(function* () {
      const started = yield* startIn(["sleep", "30"]);
      yield* Effect.addFinalizer(() => killGroup(started.pid));
      expect(groupOf(started.pid)).toBe(started.pid);
      expect(groupOf(started.pid)).not.toBe(groupOf(process.pid));

      // Killed before its wrapper records a status: lost, not exited.
      yield* killGroup(started.pid);
      const end = yield* Deferred.await(started.ended);
      expect(end.ending).toEqual({
        kind: "lost",
        detail: "It was killed by SIGKILL before it could record an exit status.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("starts a wait's command once, however often it is asked to", () =>
    Effect.gen(function* () {
      const started = yield* startIn(["sh", "-c", "echo ran >> runs.txt"]);
      const again = yield* started.runner.start(started.spawn);
      expect(again.pid).toBe(started.pid);
      // A runner that never spawned it, as after a daemon restart, finds the same pid.
      const fresh = yield* makeProcessWaitRunner().start(started.spawn);
      expect(fresh.pid).toBe(started.pid);
      yield* Deferred.await(started.ended);
      expect(NodeFS.readFileSync(NodePath.join(started.scratch, "runs.txt"), "utf8")).toBe("ran\n");
    }).pipe(Effect.scoped),
  );

  it.effect("finds an earlier start's pid after its working directory is gone", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const cwd = NodePath.join(scratch, "workspace");
      NodeFS.mkdirSync(cwd);
      const dir = NodePath.join(scratch, "waits", "wait-1");
      const spawn = { waitId: "wait-1", argv: ["true"], cwd, env: PATH_ONLY, dir };
      const { pid } = yield* makeProcessWaitRunner().start(spawn);
      NodeFS.rmSync(cwd, { recursive: true });
      expect((yield* makeProcessWaitRunner().start(spawn)).pid).toBe(pid);
    }).pipe(Effect.scoped),
  );

  it.effect("fails to start a command whose working directory is missing", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const failed = yield* makeProcessWaitRunner()
        .start({
          waitId: "wait-1",
          argv: ["true"],
          cwd: NodePath.join(scratch, "gone"),
          env: PATH_ONLY,
          dir: NodePath.join(scratch, "waits", "wait-1"),
        })
        .pipe(Effect.flip);
      expect(failed.reason).toContain("is missing");
    }).pipe(Effect.scoped),
  );
});

describe("a runner that never spawned the wait, as after a daemon restart", () => {
  it.effect("reads the exit status of a command that ended unwatched", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const dir = NodePath.join(scratch, "waits", "wait-1");
      const { pid } = yield* makeProcessWaitRunner().start({
        waitId: "wait-1",
        argv: ["sh", "-c", "echo bye; exit 4"],
        cwd: scratch,
        env: PATH_ONLY,
        dir,
      });
      yield* waitOutsideDaemon(
        "the command exits and its wrapper records the status",
        () => NodeFS.existsSync(waitFiles(dir).status) && !isAlive(pid),
      );
      const end = yield* Deferred.await(yield* watchAfresh({ waitId: "wait-1", pid, dir }));
      expect(end).toEqual({ ending: { kind: "exited", code: 4 }, tail: "bye" });
    }).pipe(Effect.scoped),
  );

  it.effect("watches a live pid until the command ends", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const go = NodePath.join(scratch, "go");
      const dir = NodePath.join(scratch, "waits", "wait-1");
      const { pid } = yield* makeProcessWaitRunner().start({
        waitId: "wait-1",
        argv: untilGo(go),
        cwd: scratch,
        env: PATH_ONLY,
        dir,
      });
      yield* Effect.addFinalizer(() => killUnlessEnded(pid, dir));
      const ended = yield* watchAfresh({ waitId: "wait-1", pid, dir });
      expect(yield* Deferred.isDone(ended)).toBe(false);

      NodeFS.writeFileSync(go, "");
      const end = yield* Deferred.await(ended);
      expect(end).toEqual({ ending: { kind: "exited", code: 0 }, tail: "finished" });
    }).pipe(Effect.scoped),
  );

  it.effect("ends as lost a wait whose pid is gone without a status", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const dir = NodePath.join(scratch, "waits", "wait-1");
      const { pid } = yield* makeProcessWaitRunner().start({
        waitId: "wait-1",
        argv: ["sleep", "30"],
        cwd: scratch,
        env: PATH_ONLY,
        dir,
      });
      yield* killGroup(pid);
      yield* waitOutsideDaemon("the killed command's pid is reaped", () => !isAlive(pid));
      const end = yield* Deferred.await(yield* watchAfresh({ waitId: "wait-1", pid, dir }));
      expect(end.ending).toEqual({
        kind: "lost",
        detail: "It ended without recording an exit status.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not wait on a pid another process has taken since", () =>
    Effect.gen(function* () {
      const scratch = yield* tempStateDir;
      const dir = NodePath.join(scratch, "waits", "wait-1");
      NodeFS.mkdirSync(dir, { recursive: true });
      // This test's own process stands in for whatever took the wait's pid.
      const end = yield* Deferred.await(
        yield* watchAfresh({ waitId: "wait-1", pid: process.pid, dir }),
      );
      expect(end.ending.kind).toBe("lost");
    }).pipe(Effect.scoped),
  );
});

/** A daemon on `dirs` with a fresh process runner, whose `stop` closes it as a restart does. */
const daemonOn = (
  dirs: { readonly root: string; readonly stateDir: string },
  options?: ProcessWaitRunnerOptions,
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const fixture = yield* setupDelegate({
      ...dirs,
      waitRunner: makeProcessWaitRunner(options),
    }).pipe(Scope.provide(scope));
    return { ...fixture, stop: Scope.close(scope, Exit.void) };
  });

/** A first daemon whose Thread `a` starts a wait on `untilGo`, then stops with it running. */
const waitThenStop = Effect.gen(function* () {
  const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
  const go = NodePath.join(yield* tempStateDir, "go");
  const first = yield* daemonOn(dirs);
  const a = (yield* first.world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
    .thread;
  const process = yield* first.world.wake(first.world.pi, a.id);
  yield* process.startTurn;
  yield* process.handled;
  const link = yield* first.world.linkOf(process);
  const waitId = field((yield* link.wait({ command: untilGo(go) })).text, "wait_id")!;
  yield* process.endTurn("completed", "Waiting on CI.");
  yield* process.handled;
  yield* first.world.drain();
  const dir = NodePath.join(dirs.stateDir, "waits", waitId);
  const pid = Number.parseInt(NodeFS.readFileSync(waitFiles(dir).pid, "utf8"), 10);
  yield* Effect.addFinalizer(() => killUnlessEnded(pid, dir));
  yield* first.stop;
  expect(isAlive(pid)).toBe(true);
  return { dirs, go, a, waitId, pid };
});

/** Waits for the wait's end to reach `a`, and returns the prompt that delivered it. */
const deliveredEnd = (
  next: Effect.Success<ReturnType<typeof daemonOn>>,
  threadId: string,
  waitId: string,
) =>
  Effect.gen(function* () {
    yield* readOutsideDaemon(
      "the restarted daemon's watch records the wait's end",
      next.regent.show(threadId),
      (shown) => shown.recentMessages.some((message) => message.id === `wait:${waitId}`),
    );
    yield* next.world.drain();
    return next.world.pi.processes.findLast((p) => p.spec.threadId === threadId)!.prompts.at(-1);
  });

describe("a real command across a daemon restart", () => {
  it.effect("that outlives the daemon reports when it ends, without running again", () =>
    Effect.gen(function* () {
      const { dirs, go, a, waitId } = yield* waitThenStop;
      const next = yield* daemonOn(dirs);
      yield* next.world.drain();
      NodeFS.writeFileSync(go, "");

      const prompt = yield* deliveredEnd(next, a.id, waitId);
      expect(prompt).toContain(`Your wait ${waitId} ended.`);
      expect(prompt).toContain("exited with code 0");
      expect(prompt).toContain("The end of its output:\nfinished");
      const log = waitFiles(NodePath.join(dirs.stateDir, "waits", waitId)).log;
      expect(NodeFS.readFileSync(log, "utf8")).toBe("finished\n");
    }).pipe(Effect.scoped),
  );

  it.effect("that ended while the daemon was down reports its exit status once it is back", () =>
    Effect.gen(function* () {
      const { dirs, go, a, waitId, pid } = yield* waitThenStop;
      NodeFS.writeFileSync(go, "");
      yield* waitOutsideDaemon("the command exits with no daemon watching", () => !isAlive(pid));

      const next = yield* daemonOn(dirs);
      const prompt = yield* deliveredEnd(next, a.id, waitId);
      expect(prompt).toContain(`Your wait ${waitId} ended.`);
      expect(prompt).toContain("exited with code 0");
    }).pipe(Effect.scoped),
  );
});

describe("a real command killed across a daemon restart (#731)", () => {
  it.effect("is killed to the last process, and ends with the kill's reason", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const scratch = yield* tempStateDir;
      const shellPid = NodePath.join(scratch, "shell.pid");
      // A grace the daemon never sees out: it stops between the SIGTERM and the SIGKILL.
      const first = yield* daemonOn(dirs, { killGrace: Duration.minutes(10) });
      const a = (yield* first.world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* first.world.wake(first.world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* first.world.linkOf(process);
      // TERM ignored, by the command's shell and so by its sleeps.
      const command = [
        "sh",
        "-c",
        `trap '' TERM; echo $$ > "$0"; while :; do sleep 1; done`,
        shellPid,
      ];
      const waitId = field((yield* link.wait({ command })).text, "wait_id")!;
      yield* process.endTurn("completed", "Waiting.");
      yield* process.handled;
      yield* first.world.drain();
      const dir = NodePath.join(dirs.stateDir, "waits", waitId);
      const wrapper = Number.parseInt(NodeFS.readFileSync(waitFiles(dir).pid, "utf8"), 10);
      const shell = yield* pidIn(scratch, "shell.pid");
      // Only while the shell lives does the wrapper's group id stay the wait's.
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => (isAlive(shell) ? killGroup(wrapper) : Effect.void)),
      );

      yield* (yield* first.world.linkOf(process)).cancel({ request_id: waitId });
      yield* waitOutsideDaemon("the SIGTERM ends the command's wrapper", () => !isAlive(wrapper));
      yield* first.stop;
      expect(isAlive(shell)).toBe(true);

      const next = yield* daemonOn(dirs, { killGrace: Duration.millis(300) });
      const prompt = yield* deliveredEnd(next, a.id, waitId);
      expect(prompt).toContain(`Your wait ${waitId} ended.`);
      expect(prompt).toContain("was cancelled after");
      yield* waitOutsideDaemon(
        "the SIGKILL ends the shell that ignored SIGTERM",
        () => !isAlive(shell),
      );
    }).pipe(Effect.scoped),
  );
});

/** The pid a test command wrote to `file` in its working directory, once it has. */
const pidIn = (scratch: string, file: string) =>
  Effect.gen(function* () {
    const path = NodePath.join(scratch, file);
    yield* waitOutsideDaemon(`the command writes ${file}`, () => {
      try {
        return NodeFS.readFileSync(path, "utf8").endsWith("\n");
      } catch {
        return false;
      }
    });
    return Number.parseInt(NodeFS.readFileSync(path, "utf8"), 10);
  });

describe("killing a wait (#715)", () => {
  it.live("kills the command's whole process group, a child of the command too", () =>
    Effect.gen(function* () {
      const started = yield* startIn([
        "sh",
        "-c",
        "echo started; sleep 60 & echo $! > child.pid; wait",
      ]);
      yield* Effect.addFinalizer(() => killGroup(started.pid));
      const child = yield* pidIn(started.scratch, "child.pid");
      expect(groupOf(child)).toBe(started.pid);

      const killed = yield* started.runner.kill({
        waitId: "wait-1",
        pid: started.pid,
        dir: NodePath.dirname(started.files.log),
      });
      expect(killed.tail).toBe("started");
      yield* waitOutsideDaemon("the killed command and its child are reaped", () =>
        [started.pid, child].every((pid) => !isAlive(pid)),
      );
      // Its watch hears it die before its wrapper records a status.
      expect((yield* Deferred.await(started.ended)).ending).toEqual({
        kind: "lost",
        detail: "It was killed by SIGTERM before it could record an exit status.",
      });
    }).pipe(Effect.scoped),
  );

  it.live("sends SIGKILL to a group still there after the grace period", () =>
    Effect.gen(function* () {
      // TERM ignored, by the command's shell and so by its sleeps.
      const started = yield* startIn(
        ["sh", "-c", "trap '' TERM; echo $$ > shell.pid; while :; do sleep 1; done"],
        { killGrace: Duration.millis(300) },
      );
      yield* Effect.addFinalizer(() => killGroup(started.pid));
      const shell = yield* pidIn(started.scratch, "shell.pid");

      yield* started.runner.kill({
        waitId: "wait-1",
        pid: started.pid,
        dir: NodePath.dirname(started.files.log),
      });
      // The shell ignored SIGTERM; only the SIGKILL that followed ends it.
      yield* waitOutsideDaemon("the killed shell is reaped", () => !isAlive(shell));
    }).pipe(Effect.scoped),
  );

  it.live("signals nothing once the command recorded its exit, and returns its exit code", () =>
    Effect.gen(function* () {
      const started = yield* startIn(["sh", "-c", "echo done"]);
      yield* Deferred.await(started.ended);
      const killed = yield* started.runner.kill({
        waitId: "wait-1",
        pid: started.pid,
        dir: NodePath.dirname(started.files.log),
      });
      expect(killed).toEqual({ tail: "done", exitCode: 0 });
    }).pipe(Effect.scoped),
  );
});

describe("a wait on a real command", () => {
  it.effect("wakes its Thread when the command exits", () =>
    Effect.gen(function* () {
      const { world } = yield* setupDelegate({ waitRunner: makeProcessWaitRunner() });
      const a = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const process = yield* world.wake(world.pi, a.id);
      yield* process.startTurn;
      yield* process.handled;
      const link = yield* world.linkOf(process);
      const started = yield* link.wait({ command: ["sh", "-c", "echo checks passed"] });
      const waitId = field(started.text, "wait_id")!;
      yield* process.endTurn("completed", "Waiting on CI.");
      yield* process.handled;
      yield* world.drain();

      // The command exits in its own process; its watch then reports to the daemon.
      yield* readOutsideDaemon(
        "the wait's command exits and its end is recorded",
        world.regent.show(a.id),
        (shown) => shown.recentMessages.some((message) => message.id === `wait:${waitId}`),
      );
      yield* world.drain();
      const woken = world.pi.processes.findLast((p) => p.spec.threadId === a.id)!;
      expect(woken.prompts.at(-1)).toContain(
        `Your wait ${waitId} ended. \`sh -c 'echo checks passed'\` exited with code 0`,
      );
      expect(woken.prompts.at(-1)).toContain("The end of its output:\nchecks passed");
      expect(woken.prompts.at(-1)).toContain(field(started.text, "log")!);
    }).pipe(Effect.scoped),
  );
});
