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
import { ENTRIES } from "../src/regentFiles.ts";
import { bundledLicences, copyAsIs, packageVersion } from "./packageParts.ts";

const REPO = NodePath.resolve(import.meta.dirname, "..");
const DIST = NodePath.join(REPO, "dist");
const PACKAGE = NodePath.join(DIST, "package");
const { values } = NodeUtil.parseArgs({ options: { version: { type: "string" } } });
const version = packageVersion(values.version);

const bin = `${ENTRIES.cli}.js`;
if (!NodeFS.existsSync(NodePath.join(PACKAGE, bin))) {
  throw new Error(`${PACKAGE} has no ${bin}. Run \`vp pack\` first, or \`vp run build:package\`.`);
}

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
copyAsIs(PACKAGE);

// Use the source maps to collect notices from the exact package versions in the chunks.
const bundled = NodeFS.globSync("**/*.js.map", { cwd: PACKAGE }).flatMap((map) => {
  const path = NodePath.join(PACKAGE, map);
  const { sources }: { sources: string[] } = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  return sources.map((source) => NodePath.resolve(NodePath.dirname(path), source));
});
NodeFS.writeFileSync(NodePath.join(PACKAGE, "BUNDLED-LICENSES.txt"), bundledLicences(bundled));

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
