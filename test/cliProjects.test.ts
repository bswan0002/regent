/**
 * `regent project rm` and `regent project rename` (#487), run in-process against a world's daemon
 * (`cliInProcess.ts`). They spawn nothing.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads and writes the world's project files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeCli } from "./cliInProcess.ts";
import { makeWorld } from "./world.ts";

const projectFile = (world: { readonly configDir: string }, name: string) =>
  NodePath.join(world.configDir, "projects", `${name}.toml`);

describe("regent project rename", () => {
  it.effect("moves the project's file and every Thread, archived ones included", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: "" } });
      const { run, json } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      const { thread: lead } = yield* json(["create", "--name", "lead"], at);
      const { thread: old } = yield* json(["create", "--name", "old"], at);
      yield* json(["archive", "old"], at);
      const before = NodeFS.readFileSync(projectFile(world, "demo"), "utf8");

      expect(yield* run(["project", "rename", "demo", "web"])).toEqual({
        code: 0,
        stdout: `Renamed project demo to web: moved ${projectFile(world, "demo")} to ${projectFile(world, "web")}, and 2 Threads.\n`,
        stderr: "",
      });

      expect(NodeFS.existsSync(projectFile(world, "demo"))).toBe(false);
      expect(NodeFS.readFileSync(projectFile(world, "web"), "utf8")).toBe(before);
      expect(yield* json(["show", lead.id])).toMatchObject({ project: "web", name: "lead" });
      expect(yield* json(["show", old.id])).toMatchObject({ project: "web", name: "old" });
      expect(yield* json(["list"], at)).toMatchObject({
        project: "web",
        threads: [{ id: lead.id }],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("moves the Threads that a file renamed by hand left under the old name", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: "" } });
      const { run, json } = makeCli(world);
      const { thread: lead } = yield* json(["create", "--name", "lead"], {
        cwd: world.dir("demo"),
      });
      NodeFS.renameSync(projectFile(world, "demo"), projectFile(world, "web"));

      expect(yield* run(["project", "rename", "demo", "web"])).toEqual({
        code: 0,
        stdout: "Moved 1 Thread from project demo to web, whose file already declares it.\n",
        stderr: "",
      });
      expect(yield* json(["show", lead.id])).toMatchObject({ project: "web" });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to merge two projects' Threads, replace a file, or take a bad name", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: "", web: "" } });
      const { run, json } = makeCli(world);
      yield* json(["create", "--name", "lead"], { cwd: world.dir("demo") });
      yield* json(["create", "--name", "lead"], { cwd: world.dir("web") });

      expect(yield* run(["project", "rename", "demo", "web"])).toEqual({
        code: 1,
        stdout: "",
        stderr: `regent: ${projectFile(world, "web")} already declares project web.\n`,
      });
      NodeFS.unlinkSync(projectFile(world, "web"));
      expect((yield* run(["project", "rename", "demo", "web"])).stderr).toBe(
        "regent: Threads already record project web, so renaming demo to it would give them demo's file, or merge two projects' Threads.\n",
      );
      expect((yield* run(["project", "rename", "demo", "bad name"])).stderr).toMatch(
        /^regent: "bad name" is not a valid project name\./,
      );
      expect((yield* run(["project", "rename", "nope", "web"])).stderr).toBe(
        `regent: No project named "nope": no Thread records it and ${projectFile(world, "nope")} does not exist.\n`,
      );
      expect(NodeFS.existsSync(projectFile(world, "demo"))).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("renames a disabled project's file too", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: "" } });
      const { run, json } = makeCli(world);
      const { thread: lead } = yield* json(["create", "--name", "lead"], {
        cwd: world.dir("demo"),
      });
      NodeFS.appendFileSync(projectFile(world, "demo"), "nonsense = 1\n");

      expect((yield* run(["project", "rename", "demo", "web"])).code).toBe(0);
      expect(NodeFS.readFileSync(projectFile(world, "web"), "utf8")).toContain("nonsense = 1");
      expect(yield* json(["show", lead.id])).toMatchObject({ project: "web" });
    }).pipe(Effect.scoped),
  );

  it.effect("moves the Threads back when it cannot move the file", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: "" } });
      const { run, json } = makeCli(world);
      const { thread: lead } = yield* json(["create", "--name", "lead"], {
        cwd: world.dir("demo"),
      });
      const projects = NodePath.dirname(projectFile(world, "demo"));
      NodeFS.chmodSync(projects, 0o555);
      const result = yield* run(["project", "rename", "demo", "web"]).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(projects, 0o755))),
      );

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(
        /^regent: Could not move .*demo\.toml to .*web\.toml: .*\. Project demo and its Threads are unchanged\.\n$/,
      );
      expect(NodeFS.existsSync(projectFile(world, "demo"))).toBe(true);
      expect(NodeFS.existsSync(projectFile(world, "web"))).toBe(false);
      expect(yield* json(["show", lead.id])).toMatchObject({ project: "demo" });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses while a Thread is attached, unless the file keeps its Rex session", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: "" } });
      const { run, json } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      yield* json(["create", "--name", "lead"], at);
      expect((yield* run(["attach", "lead"], at)).code).toBe(0);
      yield* world.drain();

      expect((yield* run(["project", "rename", "demo", "web"])).stderr).toBe(
        `regent: demo:lead is attached in Rex session demo, which would become web. Detach it first, or set rex_session = "demo" in ${projectFile(world, "demo")}.\n`,
      );
      NodeFS.appendFileSync(projectFile(world, "demo"), 'rex_session = "demo"\n');
      expect((yield* run(["project", "rename", "demo", "web"])).code).toBe(0);
    }).pipe(Effect.scoped),
  );
});

describe("regent project rm", () => {
  it.effect("waits for the project's Threads to be archived, then sets its file aside", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: "" } });
      const { run, json } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      const { thread: lead } = yield* json(["create", "--name", "lead"], at);
      yield* json(["create", "--name", "aide"], at);

      expect(yield* run(["project", "rm", "demo"])).toEqual({
        code: 1,
        stdout: "",
        stderr:
          "regent: Project demo has 2 Threads that aren't archived: lead, aide. Archive them first, with `regent archive demo:<thread>`.\n",
      });
      yield* json(["archive", "lead"], at);
      yield* json(["archive", "aide"], at);
      const file = projectFile(world, "demo");
      const before = NodeFS.readFileSync(file, "utf8");

      expect(yield* run(["project", "rm", "demo"])).toEqual({
        code: 0,
        stdout: `Removed project demo: moved ${file} to ${file}.removed. Its 2 archived Threads still record demo, and come back if you declare it again.\n`,
        stderr: "",
      });
      expect(NodeFS.existsSync(file)).toBe(false);
      expect(NodeFS.readFileSync(`${file}.removed`, "utf8")).toBe(before);
      expect((yield* run(["project", "rm", "demo"])).stderr).toBe(
        `regent: No file declares project demo: ${file} does not exist.\n`,
      );

      NodeFS.renameSync(`${file}.removed`, file);
      expect(yield* json(["show", lead.id])).toMatchObject({ project: "demo", name: "lead" });
    }).pipe(Effect.scoped),
  );
});
