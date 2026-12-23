/** The licences of the packages bundled into what `build-package.ts` and `bun/build.ts` ship. */
// @effect-diagnostics nodeBuiltinImport:off -- Repo scripts' helper, not part of the CLI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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
