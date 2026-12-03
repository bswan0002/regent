import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeModule from "node:module";

import plugin from "./index.ts";

// The rules' own tests run in-process through RuleTester (`test/ruleTester.ts`). This is the one
// test that runs the real oxlint binary on the plugin, as `vp lint` does.

// oxlint is a transitive dependency (via vite-plus), so resolve it through vite-plus.
const oxlintBin = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json"),
)
  .resolve("oxlint/package.json")
  .replace(/package\.json$/, "bin/oxlint");

const OxlintReport = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(Schema.Struct({ code: Schema.String })),
  }),
);
class OxlintReportMissing extends Schema.TaggedError<OxlintReportMissing>()("OxlintReportMissing", {
  output: Schema.String,
}) {
  override get message() {
    return `oxlint did not report JSON:\n${this.output}`;
  }
}

const decodeOxlintReport = Schema.decodeUnknownEffect(OxlintReport);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

it.layer(NodeServices.layer)("oxlint-plugin-regent", (it) => {
  it.effect("loads in oxlint with every rule registered under regent/", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const ruleNames = (yield* fs.readDirectory(path.join(import.meta.dirname, "rules")))
        .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
        .map((file) => file.slice(0, -".ts".length));
      assert.sameMembers(Object.keys(plugin.rules), ruleNames);

      // oxlint refuses a config that names a rule the plugin does not register. The plugin is
      // loaded by bare path, as vite.config.ts does, so its own meta.name sets the prefix.
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "regent-oxlint-" });
      const configPath = path.join(dir, ".oxlintrc.json");
      const fixturePath = path.join(dir, "fixture.ts");
      yield* fs.writeFileString(
        configPath,
        yield* encodeJson({
          jsPlugins: [path.join(import.meta.dirname, "index.ts")],
          rules: Object.fromEntries(ruleNames.map((name) => [`regent/${name}`, "error"])),
        }),
      );
      yield* fs.writeFileString(fixturePath, `export const label = "Refresh failed — retry";\n`);

      // Through the current Node binary: oxlint's bin is an extensionless shebang script.
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [
          oxlintBin,
          "--config",
          configPath,
          "--format",
          "json",
          fixturePath,
        ]),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectText(child.stdout), collectText(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );

      // A config oxlint refuses also exits 1, with its error in place of the JSON report.
      const output = `exit code ${exitCode}\n${stdout}${stderr}`;
      assert.strictEqual(Number(exitCode), 1, output);
      const report = yield* decodeOxlintReport(stdout).pipe(
        Effect.mapError(() => new OxlintReportMissing({ output })),
      );
      assert.deepStrictEqual(
        report.diagnostics.filter((d) => d.code.startsWith("regent(")).map((d) => d.code),
        ["regent(no-em-dash-copy)"],
      );
    }).pipe(Effect.scoped),
  );
});
