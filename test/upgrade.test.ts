/**
 * `regent upgrade` (#555) against a scratch source repository. Its commits hold a fake regent
 * package whose CLI records how `daemon restart --json` was run and answers as a restarted daemon
 * would; the build packs it with `npm pack` in place of `vp run build:package`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds a source repository and reads the install in temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  installPaths,
  packageRoot,
  readLiveInstall,
  versionDir,
} from "../src/install/installHome.ts";
import { ENTRIES } from "../src/regentFiles.ts";
import { setupAttach } from "./attachFixture.ts";
import {
  type Build,
  processRun,
  restartEnv,
  upgrade,
  type UpgradeRequest,
} from "../src/install/upgrade.ts";

/** The fake CLI: records its arguments and environment, and reports its own version as built. */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const version = require(path.join(__dirname, "..", "package.json")).version;
fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
if (process.env.FAKE_REFUSE) {
  console.log(JSON.stringify({ error: { tag: "DaemonRestartRefused", message: "Regent did not restart the daemon." } }));
  process.exit(1);
}
console.log(JSON.stringify({ restarted: true, to: { pid: 1, build: version }, stuck: [] }));
`;

const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);
const git = (dir: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
    env: gitEnv,
    encoding: "utf8",
  }).trim();

const scratch = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgu-"))),
  ),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

/** A source repository; `commit(version)` commits the fake package at that version on main. */
const sourceRepo = (root: string) => {
  const repo = NodePath.join(root, "source");
  NodeFS.mkdirSync(NodePath.join(repo, "bin"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  const commit = (version: string) => {
    NodeFS.writeFileSync(
      NodePath.join(repo, "package.json"),
      JSON.stringify({ name: "regent", version, bin: { regent: "./bin/regent.js" } }),
    );
    NodeFS.writeFileSync(NodePath.join(repo, "bin", "regent.js"), FAKE_CLI, { mode: 0o755 });
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", version);
    return git(repo, "rev-parse", "HEAD");
  };
  return { repo, commit };
};

/** Packs the checkout as the build does, counting its runs. */
const packBuild = () => {
  const built: Array<string> = [];
  const build: Build = (dir, run) =>
    run("npm", ["pack", "--silent", "--pack-destination", dir], { cwd: dir }).pipe(
      Effect.tap(() => Effect.sync(() => built.push(dir))),
      Effect.map((out) => NodePath.join(dir, out.trim().split("\n").at(-1)!)),
    );
  return { build, built };
};

const setup = Effect.gen(function* () {
  const root = yield* scratch;
  const source = sourceRepo(root);
  const paths = installPaths(NodePath.join(root, "install"));
  const record = NodePath.join(root, "record.json");
  const { build, built } = packBuild();
  const env = {
    ...process.env,
    FAKE_RECORD: record,
    REGENT_STATE_DIR: NodePath.join(root, "state"),
    REGENT_DAEMON_IDLE_SECONDS: "0",
    // As in an agent's shell: the restart must not run as this Thread.
    REGENT_THREAD: "00000000-0000-0000-0000-000000000000",
    REGENT_TOKEN: "token",
  };
  const request = (ref: string, overrides: Partial<UpgradeRequest> = {}): UpgradeRequest => ({
    paths,
    ref,
    repo: source.repo,
    restart: true,
    keep: 3,
    env,
    progress: () => Effect.void,
    build,
    run: processRun(env),
    ...overrides,
  });
  const recorded = () =>
    JSON.parse(NodeFS.readFileSync(record, "utf8")) as {
      readonly argv: ReadonlyArray<string>;
      readonly env: Record<string, string>;
    };
  return { root, source, paths, request, built, recorded };
});

describe("regent upgrade", () => {
  it.live(
    "builds main into its own directory, makes it live, and restarts the daemon from it as the human",
    () =>
      Effect.gen(function* () {
        const { source, paths, request, recorded } = yield* setup;
        const commit = source.commit("0.0.1");

        const result = yield* upgrade(request("main"));

        const id = commit.slice(0, 12);
        expect(result).toMatchObject({ commit, built: true, pruned: [], from: undefined });
        expect(result.to).toMatchObject({ link: paths.current, id, build: "0.0.1" });
        expect(result.to.root).toBe(
          NodePath.join(
            NodeFS.realpathSync(versionDir(paths, id)),
            "lib",
            "node_modules",
            "regent",
          ),
        );
        expect(result.restart).toEqual({
          _tag: "Reported",
          code: 0,
          report: { restarted: true, to: { pid: 1, build: "0.0.1" }, stuck: [] },
        });
        const restart = recorded();
        expect(restart.argv).toEqual(["daemon", "restart", "--json"]);
        expect(restart.env["REGENT_THREAD"]).toBeUndefined();
        expect(restart.env["REGENT_TOKEN"]).toBeUndefined();
        expect(restart.env["REGENT_STATE_DIR"]).toBe(request("main").env["REGENT_STATE_DIR"]);
        expect(restart.env["REGENT_DAEMON_IDLE_SECONDS"]).toBe("0");
        expect(JSON.parse(NodeFS.readFileSync(paths.restartReport, "utf8"))).toMatchObject({
          restarted: true,
        });
        expect(NodeFS.readdirSync(paths.home).filter((name) => name.startsWith(".build-"))).toEqual(
          [],
        );
      }),
  );

  it.live("moves to a newer commit, and switches back to the earlier build without building", () =>
    Effect.gen(function* () {
      const { source, request, built, recorded } = yield* setup;
      const first = source.commit("0.0.1");
      yield* upgrade(request("main"));
      source.commit("0.0.2");

      const newer = yield* upgrade(request("main"));
      expect(newer.to.build).toBe("0.0.2");
      expect(newer.from?.build).toBe("0.0.1");

      expect(recorded().argv).toEqual(["daemon", "restart", "--json"]);

      const back = yield* upgrade(request(first.slice(0, 7)));
      expect(back).toMatchObject({ built: false, commit: first, to: { build: "0.0.1" } });
      expect(built).toHaveLength(2);
      // A rollback moves the daemon to an older build, which a plain restart refuses.
      expect(recorded().argv).toEqual(["daemon", "restart", "--downgrade", "--json"]);
    }),
  );

  it.live("leaves the live build as it was when a build fails", () =>
    Effect.gen(function* () {
      const { source, paths, request } = yield* setup;
      source.commit("0.0.1");
      yield* upgrade(request("main", { restart: false }));
      source.commit("0.0.2");

      const failed = yield* Effect.flip(
        upgrade(request("main", { build: (dir, run) => run("false", [], { cwd: dir }) })),
      );

      expect(failed.message).toBe("Regent was not upgraded: `false` exited with code 1.");
      expect(readLiveInstall(paths)?.build).toBe("0.0.1");
      expect(NodeFS.readdirSync(paths.versions).filter((name) => name.startsWith("."))).toEqual([]);
    }),
  );

  it.live("keeps the most recently live builds, and the live one", () =>
    Effect.gen(function* () {
      const { source, paths, request } = yield* setup;
      const [first, second, third] = ["0.0.1", "0.0.2", "0.0.3"].map((version) =>
        source.commit(version).slice(0, 12),
      ) as [string, string, string];
      yield* upgrade(request(first, { restart: false, keep: 2 }));
      yield* upgrade(request(second, { restart: false, keep: 2 }));
      const last = yield* upgrade(request(third, { restart: false, keep: 2 }));

      expect(last.pruned).toEqual([first]);
      expect(NodeFS.readdirSync(paths.versions).toSorted()).toEqual([second, third].toSorted());
    }),
  );

  it.live(
    "keeps a build a running adapter still runs from, and removes the next oldest instead",
    () =>
      Effect.gen(function* () {
        const { source, paths, request } = yield* setup;
        const [first, second, third, fourth] = ["0.0.1", "0.0.2", "0.0.3", "0.0.4"].map((version) =>
          source.commit(version).slice(0, 12),
        ) as [string, string, string, string];
        yield* upgrade(request(first, { restart: false }));
        // A TUI attached now runs the first build's channel server, as the daemon named it.
        const server = NodePath.join(
          packageRoot(NodeFS.realpathSync(versionDir(paths, first))),
          `${ENTRIES.claudeChannel}.js`,
        );
        NodeFS.mkdirSync(NodePath.dirname(server), { recursive: true });
        NodeFS.writeFileSync(server, "setInterval(() => {}, 1000);\n");
        const adapter = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.spawn(process.execPath, [server], { stdio: "ignore" }),
          ),
          (child) => Effect.sync(() => child.kill()),
        );
        yield* Effect.callback<void>((resume) => {
          adapter.once("spawn", () => resume(Effect.void));
        });
        yield* upgrade(request(second, { restart: false }));
        yield* upgrade(request(third, { restart: false }));

        const last = yield* upgrade(request(fourth, { restart: false }));

        expect(last.pruned).toEqual([second]);
        expect(last.keptRunning).toEqual([first]);
        expect(NodeFS.readdirSync(paths.versions).toSorted()).toEqual(
          [first, third, fourth].toSorted(),
        );
      }),
  );

  it.live(
    "keeps the build a pi TUI attached with --here was launched from, after the daemon moved on",
    () =>
      Effect.gen(function* () {
        const { root, source, paths, request } = yield* setup;
        const [first, second, third, fourth] = ["0.0.1", "0.0.2", "0.0.3", "0.0.4"].map((version) =>
          source.commit(version).slice(0, 12),
        ) as [string, string, string, string];
        yield* upgrade(request(first, { restart: false }));
        const builtRoot = (id: string) => packageRoot(NodeFS.realpathSync(versionDir(paths, id)));
        // The upgrade's state directory, so its prune asks these daemons.
        const dirs = { root: NodePath.join(root, "world"), stateDir: NodePath.join(root, "state") };
        NodeFS.mkdirSync(dirs.root);
        // A daemon on the first build launches a pi TUI for `regent attach --here`. pi's
        // process title hides the extension it loads from `ps`, so only the daemon knows.
        yield* Effect.gen(function* () {
          const { idleThread, here } = yield* setupAttach({
            ...dirs,
            daemonRoot: builtRoot(first),
          });
          const { thread } = yield* idleThread;
          const wrapper = here(thread.id);
          yield* wrapper.ready();
          yield* wrapper.started;
        }).pipe(Effect.scoped);
        // With no daemon to say which builds its attached TUIs run from, nothing is removed.
        const unasked = yield* upgrade(request(second, { restart: false, keep: 1 }));
        expect(unasked.pruned).toEqual([]);
        expect(unasked.pruneSkipped).toMatch(/^the daemon could not say which builds/);
        yield* upgrade(request(third, { restart: false }));
        // The daemon restarts onto the third build, and the TUI stays attached.
        yield* setupAttach({
          ...dirs,
          daemonRoot: builtRoot(third),
        });

        const last = yield* upgrade(request(fourth, { restart: false }));

        expect(last.pruned).toEqual([second]);
        expect(last.keptRunning).toEqual([first]);
        expect(NodeFS.readdirSync(paths.versions).toSorted()).toEqual(
          [first, third, fourth].toSorted(),
        );
      }),
  );

  it.live("keeps the build it replaced even with --keep 1, so the rollback it names exists", () =>
    Effect.gen(function* () {
      const { source, paths, request } = yield* setup;
      const [first, second] = ["0.0.1", "0.0.2"].map((version) =>
        source.commit(version).slice(0, 12),
      ) as [string, string];
      yield* upgrade(request(first, { keep: 1 }));

      const result = yield* upgrade(request(second, { keep: 1 }));

      expect(result.pruned).toEqual([]);
      expect(NodeFS.readdirSync(paths.versions).toSorted()).toEqual([first, second].toSorted());
    }),
  );

  it.live("puts the live build back when the restart refuses, and removes nothing", () =>
    Effect.gen(function* () {
      const { source, paths, request } = yield* setup;
      const first = source.commit("0.0.1").slice(0, 12);
      yield* upgrade(request("main"));
      const second = source.commit("0.0.2").slice(0, 12);

      const result = yield* upgrade(
        request("main", { env: { ...request("main").env, FAKE_REFUSE: "1" }, keep: 1 }),
      );

      expect(result).toMatchObject({ reverted: true, pruned: [], to: { id: second } });
      expect(readLiveInstall(paths)?.id).toBe(first);
      expect(NodeFS.readdirSync(paths.versions).toSorted()).toEqual([first, second].toSorted());
    }),
  );

  it.live("builds from its own clone even when the shell's GIT_DIR names another repository", () =>
    Effect.gen(function* () {
      const { root, source, request } = yield* setup;
      const commit = source.commit("0.0.1");
      const env = { ...request("main").env, GIT_DIR: NodePath.join(root, "elsewhere.git") };

      const result = yield* upgrade(request("main", { env, run: processRun(env) }));

      expect(result.commit).toBe(commit);
    }),
  );

  it.live("refuses while another upgrade holds the lock", () =>
    Effect.gen(function* () {
      const { source, paths, request } = yield* setup;
      source.commit("0.0.1");
      NodeFS.mkdirSync(paths.home, { recursive: true });
      // A dead upgrade's pid, then its restart's, which still runs.
      NodeFS.writeFileSync(paths.lock, `999999999\n${process.pid}\n`);

      const refused = yield* Effect.flip(upgrade(request("main")));

      expect(refused.message).toBe(
        `Regent was not upgraded: another upgrade (pid ${process.pid}) is running; wait for it.`,
      );
      expect(readLiveInstall(paths)).toBeUndefined();
    }),
  );

  it.live("fails on a ref the repository does not have", () =>
    Effect.gen(function* () {
      const { source, request } = yield* setup;
      source.commit("0.0.1");
      const refused = yield* Effect.flip(upgrade(request("no-such-branch")));
      expect(refused.message).toBe(
        `Regent was not upgraded: ${source.repo} has no commit no-such-branch.`,
      );
    }),
  );
});

describe("restartEnv", () => {
  it("drops the shell's Regent identity and pinned build, keeping directories and idle timeout", () => {
    expect(
      restartEnv({
        PATH: "/bin",
        REGENT_THREAD: "t",
        REGENT_TOKEN: "k",
        REGENT_HOOK_CREDENTIAL: "c",
        REGENT_BUILD: "b",
        REGENT_STATE_DIR: "/s",
        REGENT_CONFIG_DIR: "/c",
        REGENT_INSTALL_DIR: "/i",
        REGENT_DAEMON_IDLE_SECONDS: "17",
        UNSET: undefined,
      }),
    ).toEqual({
      PATH: "/bin",
      REGENT_STATE_DIR: "/s",
      REGENT_CONFIG_DIR: "/c",
      REGENT_INSTALL_DIR: "/i",
      REGENT_DAEMON_IDLE_SECONDS: "17",
    });
  });

  it.effect("the upgrade helper forwards only the idle setting among Regent variables", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      NodeFS.writeFileSync(
        NodePath.join(root, "regent"),
        `#!/bin/sh
case "$1" in
  upgrade) env > "$HOME/upgrade-env" ;;
  --version) echo 'regent vtest' ;;
  daemon) echo '{"build":"test"}' ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
      const helper = NodePath.resolve(import.meta.dirname, "../.agents/skills/upgrade/upgrade.sh");
      NodeChildProcess.execFileSync("/bin/sh", [helper], {
        cwd: root,
        env: {
          HOME: root,
          PATH: `${root}:/usr/bin:/bin`,
          UPGRADE_WAIT: "0",
          REGENT_THREAD: "t",
          REGENT_TOKEN: "k",
          REGENT_STATE_DIR: "/s",
          REGENT_BUILD: "b",
          REGENT_DAEMON_IDLE_SECONDS: "0",
        },
      });
      const env = NodeFS.readFileSync(NodePath.join(root, "upgrade-env"), "utf8");
      expect(env.match(/^REGENT_.*$/gm)).toEqual(["REGENT_DAEMON_IDLE_SECONDS=0"]);
    }).pipe(Effect.scoped),
  );
});
