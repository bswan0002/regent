/**
 * Packs regent's npm tarball (#397) from `vp pack`'s output in dist/package, with a manifest
 * that keeps `private: true` (so `npm publish` refuses it) and drops what only a checkout uses.
 * Deviation from t3code, which packs `apps/server` with `files: ["dist"]`: regent's modules keep
 * the checkout's layout, so the manifest is written into the output and packs from there.
 *
 * `vp run build:package --version 1.2.3` stamps that version into the manifest, which an installed
 * regent reports as its build (#399). Without `--version` it stamps a local build's version, which
 * orders below every release (src/buildIdentity.ts).
 */
// @effect-diagnostics nodeBuiltinImport:off -- A repo script, not part of the CLI; plain Node keeps it short.
// @effect-diagnostics globalConsole:off -- Its only output is the tarball's path.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import packageJson from "../package.json" with { type: "json" };
import { isReleaseVersion, localVersion, readCommitBuild } from "../src/buildIdentity.ts";
import { ENTRIES } from "../src/regentFiles.ts";

const REPO = NodePath.resolve(import.meta.dirname, "..");
const DIST = NodePath.join(REPO, "dist");
const PACKAGE = NodePath.join(DIST, "package");
/**
 * Files the package carries as they are: the licences, and Claude's marketplace and the plugin it
 * lists, which Claude Code installs from the package's own root (#398).
 */
const AS_IS = ["LICENSE", "THIRD_PARTY_NOTICES.md", ".claude-plugin", "plugins"];
/** The plugin's own tests, which `claude plugin test` runs from the repo: no install needs them. */
const PLUGIN_TESTS = NodePath.join(REPO, "plugins", "regent", "tests");

const { values } = NodeUtil.parseArgs({ options: { version: { type: "string" } } });
// A tag's leading `v` is not part of its version.
const requested = values.version?.replace(/^v/, "");
if (requested !== undefined && !isReleaseVersion(requested)) {
  throw new Error(
    `--version ${values.version} is not a release's semver version, such as 1.2.3. Leave it out for a local build.`,
  );
}
const version = requested ?? localVersion(readCommitBuild(REPO));

const bin = `${ENTRIES.cli}.js`;
if (!NodeFS.existsSync(NodePath.join(PACKAGE, bin))) {
  throw new Error(`${PACKAGE} has no ${bin}. Run \`vp pack\` first, or \`vp run build:package\`.`);
}

// The same path is both a shell command (Perl shebang) and a Node entry
// (upgrade, wrappers and scripts). Never redirect explicit Node invocations.
const client = NodeFS.readFileSync(NodePath.join(REPO, "bin/regent.ts.pl"), "utf8");
NodeFS.writeFileSync(
  NodePath.join(PACKAGE, bin + ".pl"),
  client.replace("my $stamp = '';", `my $stamp = '${version}';`),
);
const manifest = {
  name: packageJson.name,
  version,
  private: true,
  description: packageJson.description,
  license: packageJson.license,
  type: packageJson.type,
  bin: { regent: `./${bin}` },
  // Both SDK callers supply pathToClaudeCodeExecutable. Installing the SDK again
  // would also install its unused platform executable.
  engines: packageJson.engines,
};
NodeFS.writeFileSync(
  NodePath.join(PACKAGE, "package.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
for (const file of AS_IS) {
  NodeFS.cpSync(NodePath.join(REPO, file), NodePath.join(PACKAGE, file), {
    recursive: true,
    filter: (source) => source !== PLUGIN_TESTS,
  });
}

// Use the source maps to collect notices from the exact package versions in the chunks,
// including transitive dependencies. Fail closed when a new package omits its licence.
const notices = new Map<string, string>();
for (const map of NodeFS.globSync("**/*.js.map", { cwd: PACKAGE })) {
  const path = NodePath.join(PACKAGE, map);
  const { sources }: { sources: string[] } = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  for (const source of sources) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(source);
    if (!match) continue;
    const dir = NodePath.resolve(NodePath.dirname(path), match[1]!);
    const { name, version } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(dir, "package.json"), "utf8"),
    );
    const id = `${name}@${version}`;
    if (notices.has(id)) continue;
    const files = NodeFS.readdirSync(dir)
      .filter((file) => /^(licen[cs]e|notice|copyright)/i.test(file))
      .sort()
      .map((file) => NodePath.join(dir, file));
    // https://github.com/facebook/yoga/blob/v3.2.1/LICENSE is omitted from npm.
    if (id === "yoga-layout@3.2.1")
      files.push(NodePath.join(import.meta.dirname, "yoga-LICENSE.txt"));
    if (!files.length) throw new Error(`Missing licence for ${id}`);
    notices.set(id, files.map((file) => NodeFS.readFileSync(file, "utf8")).join("\n"));
  }
}
if (!notices.size) throw new Error("No bundled dependencies found in source maps");
NodeFS.writeFileSync(
  NodePath.join(PACKAGE, "BUNDLED-LICENSES.txt"),
  [...notices.keys()]
    .sort()
    .map((id) => `=== ${id} ===\n\n${notices.get(id)}`)
    .join("\n\n"),
);

// One tarball in dist/, so the smoke test cannot pick up an older one.
for (const file of NodeFS.readdirSync(DIST)) {
  if (file.endsWith(".tgz")) NodeFS.rmSync(NodePath.join(DIST, file));
}
NodeChildProcess.execFileSync("npm", ["pack", "--silent", "--pack-destination", DIST], {
  cwd: PACKAGE,
});
const tarballs = NodeFS.readdirSync(DIST).filter((file) => file.endsWith(".tgz"));
if (tarballs.length !== 1) throw new Error("Expected one npm tarball");
console.log(NodePath.join(DIST, tarballs[0]!));
