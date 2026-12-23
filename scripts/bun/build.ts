/**
 * `vp run build:bun [--version 1.2.3] [--variant aot|bytecode|jit]`: packs regent as one compiled
 * executable into dist/bun/<variant>, for this platform only (docs/research/bun-aot.md). It keeps
 * the file layout of `scripts/build-package.ts`, so `scripts/smoke-package.sh` checks both.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A repo script, not part of the CLI; plain Node keeps it short.
// @effect-diagnostics globalConsole:off -- Its only output is the tarball's path.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import packageJson from "../../package.json" with { type: "json" };
import { ENTRIES, ENTRY_NAMES, NATIVE_BIN } from "../../src/regentFiles.ts";
import { bundledLicences, copyAsIs, packageVersion } from "../packageParts.ts";

/** `bun compile` is experimental, so a build names the exact Bun it was tested with. */
const BUN = "1.5.0";
const REPO = NodePath.resolve(import.meta.dirname, "../..");
const { platform, arch } = process;
const COMPILE: Readonly<Record<string, ReadonlyArray<string>>> = {
  aot: ["compile"],
  // Split, so a process loads only the modules it imports, as the other builds do.
  bytecode: ["build", "--compile", "--bytecode", "--format=esm", "--splitting"],
  jit: ["compile", "--no-aot", "--splitting"],
};

const { values } = NodeUtil.parseArgs({
  options: {
    version: { type: "string" },
    variant: { type: "string", default: "aot" },
  },
});
const compile = COMPILE[values.variant];
if (compile === undefined) throw new Error(`--variant takes ${Object.keys(COMPILE).join(", ")}.`);
const version = packageVersion(values.version);

const bun = process.env["BUN"] ?? "bun";
const found = NodeChildProcess.execFileSync(bun, ["--version"], { encoding: "utf8" }).trim();
if (found !== BUN) throw new Error(`Building needs Bun ${BUN}, and ${bun} is ${found}.`);

const OUT = NodePath.join(REPO, "dist", "bun", values.variant);
const PACKAGE = NodePath.join(OUT, "package");
NodeFS.rmSync(OUT, { recursive: true, force: true });
const inPackage = (...parts: ReadonlyArray<string>) => {
  const path = NodePath.join(PACKAGE, ...parts);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  return path;
};
/** Runs Bun, and returns the absolute paths of the sources it bundled. */
const runBun = (args: ReadonlyArray<string>, name: string): Promise<ReadonlyArray<string>> =>
  new Promise((resolve, reject) => {
    const metafile = NodePath.join(OUT, `${name}.meta.json`);
    const child = NodeChildProcess.spawn(bun, [...args, `--metafile=${metafile}`], {
      cwd: REPO,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`bun ${args[0]} exited with code ${code}`));
      const { inputs } = JSON.parse(NodeFS.readFileSync(metafile, "utf8"));
      resolve(Object.keys(inputs).map((input) => NodePath.resolve(REPO, input)));
    });
  });

const executable = inPackage(NATIVE_BIN);
const extension = inPackage("src", "piExtension.js");
const [compiled, extended] = await Promise.all([
  runBun(
    // Ink imports its devtools, which regent does not install, only under DEV=true.
    [
      ...compile,
      "bin/regent.compiled.ts",
      "--external=react-devtools-core",
      "--outfile",
      executable,
    ],
    "compile",
  ),
  // pi loads its extension into its own process, so that one stays JavaScript. It sits one level
  // below the root, as `regentFiles.ts` expects of a built module.
  runBun(
    ["build", `${ENTRIES.piExtension}.ts`, "--target=node", "--minify", "--outfile", extension],
    "extension",
  ),
  new Promise<void>((resolve, reject) => {
    if (platform !== "darwin") return resolve();
    const library = inPackage("lib", "libsqlite3.dylib");
    NodeChildProcess.spawn(NodePath.join(import.meta.dirname, "build-sqlite.sh"), [library], {
      stdio: ["ignore", "ignore", "inherit"],
    }).once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`build-sqlite.sh exited with code ${code}`)),
    );
  }),
]);

// The files regent names when it starts one of its processes. The executable knows each by its
// path. Run by Node, as a Node-packaged regent's upgrade does, a file hands over to the executable.
for (const name of ENTRY_NAMES) {
  const file = `${ENTRIES[name]}.js`;
  const up = NodePath.relative(NodePath.dirname(file), ".");
  NodeFS.writeFileSync(
    inPackage(file),
    name === "piExtension"
      ? `export { default } from "../../piExtension.js";\n`
      : [
          `#!/usr/bin/env node`,
          `import { fileURLToPath } from "node:url";`,
          `const runtime = fileURLToPath(new URL("${up}/${NATIVE_BIN}", import.meta.url));`,
          `const args = [runtime, fileURLToPath(import.meta.url), ...process.argv.slice(2)];`,
          `// Replaces this process, so signals and the exit code are the executable's own.`,
          `process.execve(runtime, args, process.env);`,
          ``,
        ].join("\n"),
    // A managed install's link on PATH names bin/regent.js.
    { mode: 0o755 },
  );
}
copyAsIs(PACKAGE);
NodeFS.writeFileSync(
  inPackage("BUNDLED-LICENSES.txt"),
  bundledLicences([...compiled, ...extended]),
);
NodeFS.writeFileSync(
  inPackage("package.json"),
  `${JSON.stringify(
    {
      name: packageJson.name,
      version,
      private: true,
      description: packageJson.description,
      license: packageJson.license,
      type: packageJson.type,
      bin: { regent: `./${NATIVE_BIN}` },
      os: [platform],
      cpu: [arch],
    },
    null,
    2,
  )}\n`,
);

NodeChildProcess.execFileSync("npm", ["pack", "--silent", "--pack-destination", OUT], {
  cwd: PACKAGE,
});
const tarballs = NodeFS.readdirSync(OUT).filter((file) => file.endsWith(".tgz"));
if (tarballs.length !== 1) throw new Error("Expected one npm tarball");
console.log(NodePath.join(OUT, tarballs[0]!));
