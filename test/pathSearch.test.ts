/** The paths Chat's @ picker offers (#902), from real git checkouts. */
// @effect-diagnostics nodeBuiltinImport:off -- Tests write files and real git repositories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { WorkspacePaths } from "../src/workspaces/operations.ts";
import { makePathSearch } from "../src/workspaces/pathSearch.ts";
import { gitIn, initRepo, setupCreate, single } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";

const write = (root: string, ...paths: ReadonlyArray<string>) => {
  for (const path of paths) {
    const full = NodePath.join(root, path);
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, "x\n");
  }
};

const repo = Effect.gen(function* () {
  const root = NodePath.join(yield* tempStateDir, "repo");
  initRepo(root);
  const search = yield* makePathSearch;
  const find = (query: string) =>
    search(root, query).pipe(Effect.map((found) => found.map(({ path }) => path)));
  return { root, search, find };
});

describe("searching a workspace's paths", () => {
  it.effect("finds tracked, untracked and hidden files, and the directories that hold them", () =>
    Effect.gen(function* () {
      const { root, search, find } = yield* repo;
      write(root, "src/tui/Chat.ts", ".config/wt.toml", "my docs/read me.md", "src/日本語.ts");
      gitIn(root, "add", "src/tui/Chat.ts");
      expect(yield* search(root, "Chat.ts")).toEqual([{ kind: "file", path: "src/tui/Chat.ts" }]);
      expect(yield* search(root, "tui")).toContainEqual({ kind: "directory", path: "src/tui/" });
      expect(yield* find("wt.toml")).toEqual([".config/wt.toml"]);
      expect(yield* find("readme.md")).toContain("my docs/read me.md");
      expect(yield* find("日本")).toEqual(["src/日本語.ts"]);
      // Nothing typed yet: what the workspace holds, its directories first.
      expect((yield* find("")).slice(0, 4)).toEqual([".config/", "my docs/", "src/", "README.md"]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves out ignored trees until a typed prefix names one", () =>
    Effect.gen(function* () {
      const { root, find } = yield* repo;
      write(root, ".gitignore", "src/auto.ts", "dist/auto.js", "dist/deep/auto.map");
      NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), "dist/\n.repos/\n");
      // A pinned clone keeps its own rules.
      initRepo(NodePath.join(root, ".repos/lib"));
      write(root, ".repos/lib/prompt/autocomplete.tsx", ".repos/lib/out/autocomplete.js");
      NodeFS.writeFileSync(NodePath.join(root, ".repos/lib/.gitignore"), "out/\n");
      expect(yield* find("auto")).toEqual(["src/auto.ts"]);
      expect(yield* find("dist/auto")).toEqual(
        expect.arrayContaining(["dist/auto.js", "dist/deep/auto.map"]),
      );
      const pinned = ".repos/lib/prompt/autocomplete.tsx";
      for (const query of [".repos/lib/prompt/auto", ".repos/lib/auto", ".repos/auto"])
        expect(yield* find(query)).toEqual([pinned]);
      expect(yield* find("./src/auto")).toEqual(["src/auto.ts"]);
    }).pipe(Effect.scoped),
  );

  it.effect("stays in the workspace, and out of git's own files", () =>
    Effect.gen(function* () {
      const { root, find } = yield* repo;
      write(NodePath.dirname(root), "outside/secret.txt");
      NodeFS.symlinkSync("../outside", NodePath.join(root, "link"));
      NodeFS.symlinkSync("../outside/secret.txt", NodePath.join(root, "leak.txt"));
      NodeFS.symlinkSync(".git", NodePath.join(root, "internals"));
      NodeFS.symlinkSync("README.md", NodePath.join(root, "readable.md"));
      expect(yield* find("")).toEqual(["readable.md", "README.md"]);
      for (const query of [
        "link",
        "leak",
        "internals/",
        "../outside/",
        "/etc/",
        "link/",
        "src/../../outside/",
        ".git/",
        "HEAD",
      ])
        expect(yield* find(query)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops deleted files and names a composer cannot hold, and sees new ones", () =>
    Effect.gen(function* () {
      const { root, find } = yield* repo;
      write(root, "note one.md", "note\nsplit.md");
      gitIn(root, "add", ".");
      NodeFS.rmSync(NodePath.join(root, "README.md"));
      expect(yield* find("README")).toEqual([]);
      expect(yield* find("note")).toEqual(["note one.md"]);
      write(root, "note two.md");
      yield* TestClock.adjust("5 seconds");
      expect(yield* find("note")).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("searches a directory of several repositories, each with its own rules", () =>
    Effect.gen(function* () {
      const { root, find } = yield* repo;
      const many = NodePath.join(NodePath.dirname(root), "many");
      for (const name of ["api", "web"]) initRepo(NodePath.join(many, name));
      write(many, "web/app.ts", "web/node_modules/app.ts", "web/.gitignore");
      NodeFS.writeFileSync(NodePath.join(many, "web/.gitignore"), "node_modules\n");
      const search = yield* makePathSearch;
      expect(yield* search(many, "app.ts")).toEqual([{ kind: "file", path: "web/app.ts" }]);
      expect(yield* find("app.ts")).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("answers each Thread from its own worktree, and fails for one that is gone", () =>
    Effect.gen(function* () {
      const { world, regent } = yield* setupCreate({ git: true });
      const isolated = (name: string) =>
        Effect.gen(function* () {
          const { thread } = single(
            yield* world.dispatch("thread.create", {
              project: "alpha",
              name,
              task: "Go.",
              isolation: "isolated",
            }),
          );
          const settled = yield* regent.settled(thread.id);
          write(settled.path, `only-${name}.ts`);
          return { id: thread.id, path: settled.path };
        });
      const one = yield* isolated("one");
      const two = yield* isolated("two");
      const find = (threadId: string) => world.query(WorkspacePaths, { threadId, query: "only" });
      expect(yield* find(one.id)).toEqual([{ kind: "file", path: "only-one.ts" }]);
      expect(yield* find(two.id)).toEqual([{ kind: "file", path: "only-two.ts" }]);
      NodeFS.rmSync(two.path, { recursive: true });
      expect((yield* Effect.flip(find(two.id))).message).toContain("Could not search");
    }).pipe(Effect.scoped),
  );
});
