/**
 * Packs regent's npm tarball (#397) from `vp pack`'s output in dist/package, with a manifest
 * that keeps `private: true` (so `npm publish` refuses it) and drops what only a checkout uses.
 * Deviation from t3code, which packs `apps/server` with `files: ["dist"]`: regent's modules keep
 * the checkout's layout, so the manifest is written into the output and packs from there.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A repo script, not part of the CLI; plain Node keeps it short.
// @effect-diagnostics globalConsole:off -- Its only output is the tarball's path.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { ENTRIES } from "../src/regentFiles.ts";

const REPO = NodePath.resolve(import.meta.dirname, "..");
const DIST = NodePath.join(REPO, "dist");
const PACKAGE = NodePath.join(DIST, "package");
/**
 * Files the package carries as they are: the licences, and Claude's marketplace and the plugin it
 * lists, which Claude Code installs from the package's own root (#398).
 */
const AS_IS = ["LICENSE", "THIRD_PARTY_NOTICES.md", ".claude-plugin", "plugins"];

const bin = `${ENTRIES.cli}.js`;
if (!NodeFS.existsSync(NodePath.join(PACKAGE, bin))) {
  throw new Error(`${PACKAGE} has no ${bin}. Run \`vp pack\` first, or \`vp run build:package\`.`);
}

const manifest = {
  name: packageJson.name,
  version: packageJson.version,
  private: true,
  description: packageJson.description,
  license: packageJson.license,
  type: packageJson.type,
  bin: { regent: `./${bin}` },
  dependencies: packageJson.dependencies,
  engines: packageJson.engines,
};
NodeFS.writeFileSync(
  NodePath.join(PACKAGE, "package.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
for (const file of AS_IS) {
  NodeFS.cpSync(NodePath.join(REPO, file), NodePath.join(PACKAGE, file), { recursive: true });
}

// One tarball in dist/, so the smoke test cannot pick up an older one.
for (const file of NodeFS.readdirSync(DIST)) {
  if (file.endsWith(".tgz")) NodeFS.rmSync(NodePath.join(DIST, file));
}
const packed: ReadonlyArray<{ readonly filename: string }> = JSON.parse(
  NodeChildProcess.execFileSync("npm", ["pack", "--json", "--pack-destination", DIST], {
    cwd: PACKAGE,
    encoding: "utf8",
  }),
);
console.log(NodePath.join(DIST, packed[0]!.filename));
