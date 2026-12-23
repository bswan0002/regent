/** What the Node package (`build-package.ts`) and the compiled one (`bun/build.ts`) both ship. */
// @effect-diagnostics nodeBuiltinImport:off -- Repo scripts' helper, not part of the CLI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { isReleaseVersion, localVersion, readCommitBuild } from "../src/buildIdentity.ts";

const REPO = NodePath.resolve(import.meta.dirname, "..");
/**
 * Files the package carries as they are: the licences, and Claude's marketplace and the plugin it
 * lists, which Claude Code installs from the package's own root (#398).
 */
const AS_IS = ["LICENSE", "THIRD_PARTY_NOTICES.md", ".claude-plugin", "plugins"];
/** The plugin's own tests, which `claude plugin test` runs from the repo: no install needs them. */
const PLUGIN_TESTS = NodePath.join(REPO, "plugins", "regent", "tests");

export const copyAsIs = (packageDir: string): void => {
  for (const file of AS_IS) {
    NodeFS.cpSync(NodePath.join(REPO, file), NodePath.join(packageDir, file), {
      recursive: true,
      filter: (source) => source !== PLUGIN_TESTS,
    });
  }
};

/** The version to stamp: `--version`'s, or a local build's. */
export const packageVersion = (flag: string | undefined): string => {
  // A tag's leading `v` is not part of its version.
  const requested = flag?.replace(/^v/, "");
  if (requested !== undefined && !isReleaseVersion(requested)) {
    throw new Error(
      `--version ${flag} is not a release's semver version, such as 1.2.3. Leave it out for a local build.`,
    );
  }
  return requested ?? localVersion(readCommitBuild(REPO));
};

/**
 * The text of `BUNDLED-LICENSES.txt`, from the absolute paths of every bundled source, so it
 * covers the exact package versions, transitive ones included. Fails closed when a new package
 * omits its licence.
 */
export const bundledLicences = (sources: Iterable<string>): string => {
  const notices = new Map<string, string>();
  for (const source of sources) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(source);
    if (!match) continue;
    const dir = match[1]!;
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
  if (!notices.size) throw new Error("No bundled dependencies found");
  return [...notices.keys()]
    .sort()
    .map((id) => `=== ${id} ===\n\n${notices.get(id)}`)
    .join("\n\n");
};
