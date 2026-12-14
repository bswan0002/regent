/**
 * Finds files and directories in a Thread's workspace for Chat's @ picker (#902).
 *
 * Ranking follows OpenCode's ripgrep index (`packages/core/src/filesystem/search.ts`): fuzzysort
 * over files and the directories that hold them. Scoping follows pi's `resolveScopedFuzzyQuery`: a
 * typed prefix that names a directory is searched on its own, even an ignored one. Deviation: git
 * lists the files, where OpenCode runs ripgrep or fff. regent already needs git, and
 * `git ls-files` takes milliseconds without a watcher or a native package.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A walk reads directories with their entry types.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import fuzzysort from "fuzzysort";
import { git, gitExit, WorkspaceCommandFailed } from "./git.ts";
import type { WorkspacePath } from "./operations.ts";

const LIMIT = 20;
const WALK_LIMIT = 100_000;
const GIT_TIMEOUT_MS = 15_000;
/** Typing searches one listing. A file made since shows up once it expires. */
const LISTING_TTL = "3 seconds";

/** The composer drops these characters, so a path that holds one cannot be written in it. */
const UNWRITABLE = /[\x00-\x1f\x7f-\x9f�\p{Bidi_Control}]/u;

/** Paths relative to the listed directory. A directory's ends in a slash. */
interface Listing {
  readonly paths: ReadonlyArray<Fuzzysort.Prepared>;
}

const attempt = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({
    try: read,
    catch: (error) => new WorkspaceCommandFailed({ detail: String(error) }),
  });

const gitFiles = (dir: string) =>
  git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], GIT_TIMEOUT_MS).pipe(
    Effect.map(({ stdout }) => stdout.split("\0").filter((path) => path !== "")),
  );

/**
 * Files under a directory git does not list: one that is ignored, or outside any repository. The
 * shallowest come first, so the limit cuts the deepest. A repository inside keeps its own rules.
 */
const walk = Effect.fn("pathSearch.walk")(function* (root: string) {
  const files: Array<string> = [];
  const queue = [""];
  for (let at = 0; at < queue.length && files.length < WALK_LIMIT; at++) {
    const dir = queue[at]!;
    const full = NodePath.join(root, dir);
    const entries = yield* attempt(() => NodeFSP.readdir(full, { withFileTypes: true })).pipe(
      // A directory the user cannot read hides only itself.
      Effect.catch((error) => (dir === "" ? Effect.fail(error) : Effect.succeed([]))),
    );
    if (dir !== "" && entries.some(({ name }) => name === ".git")) {
      const nested = yield* gitFiles(full).pipe(Effect.option);
      if (nested._tag === "Some") {
        files.push(...nested.value.slice(0, WALK_LIMIT).map((file) => dir + file));
        continue;
      }
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      if (entry.isDirectory()) queue.push(`${dir}${entry.name}/`);
      else files.push(dir + entry.name);
    }
  }
  return files;
});

const list = Effect.fn("pathSearch.list")(function* (dir: string) {
  const ignored = yield* gitExit(dir, ["check-ignore", "-q", "."], GIT_TIMEOUT_MS);
  // 0: ignored. 1: not ignored. 128: not a repository.
  const files = yield* ignored.exitCode === 1 ? gitFiles(dir) : walk(dir);
  const paths = new Set<string>();
  for (const file of files) {
    if (UNWRITABLE.test(file)) continue;
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1))
      paths.add(file.slice(0, slash + 1));
    paths.add(file);
  }
  return { paths: [...paths].map((path) => fuzzysort.prepare(path)) } satisfies Listing;
});

/** What a directory holds comes first, its own directories before its files. */
const unranked = ({ paths }: Listing) => {
  const direct: Array<string> = [];
  const deeper: Array<string> = [];
  for (const { target } of paths) {
    const inner = target.indexOf("/");
    (inner === -1 || inner === target.length - 1 ? direct : deeper).push(target);
  }
  const isFile = (path: string) => Number(!path.endsWith("/"));
  direct.sort((a, b) => isFile(a) - isFile(b) || a.localeCompare(b));
  return [...direct, ...deeper];
};

const rank = (listing: Listing, query: string) => {
  if (query === "") return unranked(listing);
  const found = fuzzysort.go(query, listing.paths, { limit: LIMIT * 5 });
  // fuzzysort otherwise keeps every query it has seen.
  fuzzysort.cleanup();
  return found.map(({ target }) => target);
};

/** git's index can name a file that is gone, and a submodule or a link to a directory as a file. */
const onDisk = (root: string, path: string) =>
  attempt(() => NodeFSP.stat(NodePath.join(root, path)).then((stat) => stat.isDirectory())).pipe(
    Effect.catch(() => attempt(() => NodeFSP.lstat(NodePath.join(root, path)).then(() => false))),
    Effect.map((directory): WorkspacePath => {
      const plain = path.replace(/\/$/, "");
      return directory ? { kind: "directory", path: `${plain}/` } : { kind: "file", path: plain };
    }),
    Effect.option,
  );

const within = (root: string, path: string) =>
  path === root || path.startsWith(root + NodePath.sep);

/** The directory a query's typed prefix names, or undefined when it names none. */
const scopeOf = (root: string, prefix: string) =>
  attempt(async () => {
    const dir = await NodeFSP.realpath(NodePath.join(root, prefix));
    return (await NodeFSP.stat(dir)).isDirectory() ? dir : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

export const makePathSearch = Effect.gen(function* () {
  const listings = yield* Cache.makeWith(list, {
    capacity: 8,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? LISTING_TTL : 0),
  });
  return Effect.fn("pathSearch.search")(function* (cwd: string, typed: string) {
    const root = yield* attempt(() => NodeFSP.realpath(cwd));
    const query = typed.replace(/^(?:\.\/+)+/, "");
    const prefix = query.slice(0, query.lastIndexOf("/") + 1);
    const steps = prefix.split("/");
    // Nothing outside the workspace, and none of git's own files.
    if (query.startsWith("/") || steps.includes("..") || steps.includes(".git")) return [];
    const scope = prefix === "" ? root : yield* scopeOf(root, prefix);
    if (scope !== undefined && !within(root, scope)) return [];
    const ranked =
      scope === undefined
        ? rank(yield* Cache.get(listings, root), query)
        : rank(yield* Cache.get(listings, scope), query.slice(prefix.length)).map(
            (path) => prefix + path,
          );
    const found: Array<WorkspacePath> = [];
    for (const path of ranked) {
      if (found.length === LIMIT) break;
      const entry = yield* onDisk(root, path);
      if (entry._tag === "Some") found.push(entry.value);
    }
    return found;
  });
});
