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

// oxlint is a transitive dependency (via vite-plus), so resolve it through vite-plus.
const oxlintBin = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json"),
)
  .resolve("oxlint/package.json")
  .replace(/package\.json$/, "bin/oxlint");

const OxlintReport = Schema.fromJsonString(
  Schema.Struct({
    // A directive oxlint reports as unused has no code, only its message.
    diagnostics: Schema.Array(
      Schema.Struct({ code: Schema.optionalKey(Schema.String), message: Schema.String }),
    ),
  }),
);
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
  it.effect("loads in oxlint with every rule under regent/, in config and directives", () =>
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
      // The second statement's directive names a rule as `regent/<rule>`. It suppresses the rule,
      // or oxlint reports it unused. RuleTester ignores directives, so this is where a suppressed
      // site is checked.
      yield* fs.writeFileString(
        fixturePath,
        [
          `export const label = "Refresh failed — retry";`,
          `// oxlint-disable-next-line regent/no-hand-written-thread-state -- printed when present.`,
          `export const archived = (view: { archivedAt: string | null }) => view.archivedAt == null ? [] : [view.archivedAt];`,
          ``,
        ].join("\n"),
      );

      // Through the current Node binary: oxlint's bin is an extensionless shebang script.
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [
          oxlintBin,
          "--config",
          configPath,
          "--format",
          "json",
          "--report-unused-disable-directives-severity=error",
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
      assert.match(stdout, /^\s*\{/, output);
      const report = yield* decodeOxlintReport(stdout);
      assert.deepStrictEqual(
        report.diagnostics
          .map((d) => d.code ?? d.message)
          .filter((code) => code.startsWith("regent(") || code.startsWith("Unused")),
        ["regent(no-em-dash-copy)"],
      );
    }).pipe(Effect.scoped),
  );
});
