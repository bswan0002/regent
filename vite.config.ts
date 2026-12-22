/**
 * The one config file for Vite+ (`vp`): tests, formatting (oxfmt), linting (oxlint), and the
 * staged pre-commit checks.
 *
 * Copied from t3code's root `vite.config.ts` (commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md.
 * So are `.vite-hooks/pre-commit`, `patches/@effect__vitest@4.1.6.patch` (verbatim), and the
 * Vite+ parts of `pnpm-workspace.yaml`, `knip.jsonc`, and the package.json scripts.
 * Deviations from t3code, each with its reason:
 * - No `run` block. t3code uses it for a remote task cache and to run two knip passes side by
 *   side; regent has one package, so one knip pass and no cache.
 * - package.json `test` is `vp test run`, t3code's per-package test script; t3code's root runs
 *   `vp run -r test` across its workspaces, and regent has one package.
 * - package.json has `knip` and `knip:check` only. t3code splits `knip:check` into a files pass
 *   and a per-workspace exports pass, which a single package does not need. It also has
 *   `knip:production`, left out because regent's only consumers of its Module and client APIs
 *   are tests so far, so a production pass reports the test harness and those APIs as unused.
 * - No knip `--preprocessor`: t3code's preprocessor reads its schema packages, which regent lacks.
 * - pnpm-workspace.yaml keeps only t3code's Vite+ entries: the vite-plus and @effect/vitest
 *   pins, the vite override, the @effect/vitest patch and package extension, the vite peer
 *   rules, and `strictPeerDependencies`. The vite override is inline rather than a catalog
 *   entry, because knip reports a catalog entry that no package.json names. Left out, because
 *   they serve t3code's other dependencies: `allowBuilds`, `permissions`, `publicHoistPattern`,
 *   the other overrides and patches, and `minimumReleaseAgeExclude` (pnpm installs today's
 *   Vite+ pins here without it).
 * - Tests import `vite-plus/test`, as t3code's do, and lint bans a bare `vitest` import.
 * - `typecheck` runs `effect-tsgo tsrs --noEmit`, t3code's per-package script, from the root.
 *   As in t3code's packages, no `typescript` devDependency: effect-tsgo brings its own compiler.
 * - No `resolve.alias`. The `~` alias points into t3code's web app; regent has none.
 * - `test` keeps regent's own settings (`include`, which adds the lint plugin's tests, a 30 s `testTimeout` where t3code has 60 s)
 *   and takes only `environment`, `allowOnly`, and `retry` from t3code. Dropped: `hookTimeout`
 *   (60 s; the default suits regent's hooks), t3code's `env`, `exclude`, `setupFiles`, `fakeTimers`,
 *   and `projects`. regent's own `env` names the test runner, so the Daemons a test starts stop
 *   with the run (#371, `src/daemon/runnerWatch.ts`). Its own `setupFiles`, `test/setup.ts`, is
 *   the counterpart of t3code's `providerEnv.ts`: it removes the `REGENT_*` variables a live
 *   Thread's shell holds (#595). t3code's root test config exists to split per-package projects,
 *   and its other setup files and fake-timer list serve its web and git tests; regent's tests
 *   drive time through Effect's TestClock.
 * - `fmt.ignorePatterns` and `lint.ignorePatterns` list only paths regent has (`.repos/` among
 *   them), plus the agent skills (`.agents/`, `.claude/`), forked from mattpocock/skills and kept
 *   in their upstream formatting.
 * - No `fmt.overrides`: t3code's one override formats a devcontainer file regent does not have.
 * - `lint.plugins` drops `react`, and `lint.jsPlugins` drops `@shadcn/lint`, with every rule and
 *   override that names it.
 * - `lint.jsPlugins` loads `oxlint-plugin-regent` in place of `oxlint-plugin-t3code`. It has
 *   t3code's Effect and test rules (its `index.ts` lists what it leaves out, and why), with
 *   t3code's `error` severities. Overrides keep only those rules' entries: `prefer-effect-fn` off
 *   in test code (minus t3code's `packages/provider-testing`), `no-em-dash-copy` on `src/**`
 *   (in t3code, every app's and package's `src`), with regent's own `no-ben-in-copy` beside it, and `no-global-process-runtime` off in
 *   `src/HostProcess.ts` (t3code's `packages/shared/src/HostProcess.ts`). t3code's other
 *   entries for these rules (`scripts/npm-launcher/**`) name paths regent does not have.
 * - `eslint/no-restricted-imports` replaces t3code's React, mobile, and UI paths with one
 *   regent path: `vitest`, which is not a direct dependency here (see below).
 */
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { ENTRIES, ENTRY_NAMES, entryPath } from "./src/regentFiles.ts";

const RESTRICTED_IMPORT_PATHS = [
  {
    name: "vitest",
    message:
      "Import from vite-plus/test, or from @effect/vitest. vitest is not a direct dependency: Vite+ bundles it, and @effect/vitest is patched to use it.",
  },
];

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts", "oxlint-plugin-regent/**/*.test.ts"],
    testTimeout: 30_000,
    // This config loads in the runner's main process, which outlives every test worker.
    env: { REGENT_TEST_RUNNER_PID: String(process.pid) },
    // Removes the REGENT_* variables of a live Thread the run was started from (#595).
    setupFiles: ["test/setup.ts"],
    allowOnly: !process.env.CI,
    // Flaky tests are fixed, not retried.
    retry: 0,
  },
  // Bundle as t3code's apps/server does. Shared chunks live one level below the root
  // because regentFiles derives the installed root from import.meta.dirname.
  pack: {
    entry: Object.fromEntries(ENTRY_NAMES.map((name) => [ENTRIES[name], entryPath(name)])),
    format: "esm",
    minify: true,
    sourcemap: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    deps: {
      alwaysBundle: /^(?!react-devtools-core$)/,
      neverBundle: ["react-devtools-core"],
      onlyBundle: false,
    },
    root: ".",
    outDir: "dist/package",
    fixedExtension: false,
    platform: "node",
    report: false,
    // Comments name source files, which the package does not have. Licence comments stay.
    inputOptions: { experimental: { attachDebugInfo: "none" } },
    outputOptions: {
      chunkFileNames: "src/[name]-[hash].js",
      comments: { legal: true, annotation: true, jsdoc: false },
    },
  },
  staged: {
    // In order, so lint reads the formatted file. CI lint failures cost a full round trip.
    "*": ["vp fmt --no-error-on-unmatched-pattern", "vp lint --no-error-on-unmatched-pattern"],
    // knip checks the whole repo, so it takes no file list. Any code or manifest change can leave
    // a file, export, or dependency unused.
    "{*.{js,jsx,ts,tsx,mjs,cjs,mts,cts},package.json,knip.jsonc}": () => "vp run knip:check",
  },
  fmt: {
    ignorePatterns: [
      // Read-only reference clones (vp run sync:repos).
      ".repos/**",
      // Agent skills forked from mattpocock/skills (.agents/skills/README.md).
      ".agents/**",
      ".claude/**",
      // Generated by `vp run docs:cli`; `vp run docs:cli:check` keeps it in step with the CLI.
      "docs/user/reference/cli/**",
      "dist",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
    ],
    sortPackageJson: {},
  },
  lint: {
    ignorePatterns: [
      ".repos",
      ".repos/**",
      ".agents/**",
      ".claude/**",
      "dist",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
    ],
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
    jsPlugins: ["./oxlint-plugin-regent/index.ts"],
    categories: {
      correctness: "warn",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
      "eslint/no-control-regex": "off",
      "typescript/no-this-alias": "off",
      "unicorn/prefer-add-event-listener": "off",
      "unicorn/prefer-string-starts-ends-with": "off",
      "unicorn/prefer-set-has": "off",
      "unicorn/prefer-array-find": "off",
      "unicorn/no-new-array": "off",
      "unicorn/no-array-reverse": "off",
      "typescript/no-extraneous-class": "error",
      "eslint/no-empty-pattern": "error",
      "eslint/no-new": "error",
      "unicorn/no-useless-spread": "error",
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "eslint/no-unsafe-optional-chaining": "error",
      "eslint/no-unneeded-ternary": "error",
      "unicorn/no-useless-fallback-in-spread": "error",
      "unicorn/require-module-specifiers": "error",
      "unicorn/no-array-sort": "off",
      "unicorn/consistent-function-scoping": "off",
      "oxc/no-map-spread": "off",
      "eslint/no-shadow": "off",
      "eslint/no-await-in-loop": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/consistent-return": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-duplicate-type-constituents": "off",
      "typescript/no-floating-promises": "off",
      "typescript/no-implied-eval": "off",
      "typescript/no-meaningless-void-operator": "off",
      "typescript/no-redundant-type-constituents": "off",
      "typescript/no-unnecessary-boolean-literal-compare": "off",
      "typescript/no-unnecessary-type-conversion": "off",
      "typescript/no-unnecessary-type-arguments": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unnecessary-type-parameters": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/await-thenable": "off",
      "typescript/require-array-sort-compare": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "eslint/no-restricted-imports": ["error", { paths: RESTRICTED_IMPORT_PATHS }],
      "regent/no-global-process-runtime": "error",
      "regent/no-inline-schema-compile": "error",
      "regent/no-manual-effect-runtime-in-tests": "error",
      // Test files and the helpers directly in a test/ directory (the rules check the filename).
      "regent/no-polling-loop-in-tests": "error",
      "regent/no-real-time-wait-in-tests": "error",
      // Test files only.
      "regent/no-test-in-loop": "error",
      "regent/no-test-timeout-or-unreasoned-skip": "error",
      "regent/no-wall-clock-in-tests": "error",
      "regent/namespace-node-imports": "error",
      "regent/prefer-catch-tags": "error",
      "regent/prefer-effect-fn": "error",
      "regent/require-suppression-reason": "error",
    },
    overrides: [
      {
        files: [
          "**/*.{test,spec,testkit}.{ts,tsx}",
          "**/{test,tests,testkit,testing,fixtures,integration}/**",
        ],
        rules: { "regent/prefer-effect-fn": "off" },
      },
      {
        files: ["src/**"],
        excludeFiles: ["**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}", "**/testkit/**"],
        rules: { "regent/no-em-dash-copy": "error", "regent/no-ben-in-copy": "error" },
      },
      {
        // A client's code: Verbs (src/client) attaches the sender, and the daemon's side receives it.
        files: ["src/**"],
        excludeFiles: ["src/client/**", "src/daemon/**", "src/engine/**", "src/**/*Module.ts"],
        rules: { "regent/sender-through-verbs": "error" },
      },
      {
        // The attach row is the attach area's own (#610): the migrations declare its table.
        files: ["src/**"],
        excludeFiles: ["src/attach/**", "src/daemon/migrations.ts"],
        rules: { "regent/attach-table-in-attach-area": "error" },
      },
      {
        // The one-while-idle rule is the inbox's (#627). The harness entries set the fact, which is no read.
        files: ["src/**"],
        excludeFiles: ["src/headless/inbox.ts"],
        rules: { "regent/steer-fact-in-inbox": "error" },
      },
      {
        // A delivery's move is the transition table's module's (#691): it builds every delivery event.
        files: ["src/**"],
        excludeFiles: ["src/headless/deliveryTransitions.ts"],
        rules: { "regent/delivery-event-in-transitions": "error" },
      },
      {
        // The label (#612): the vocabulary module is where a qualified name is written.
        files: ["src/**"],
        excludeFiles: ["src/threads/vocabulary.ts"],
        rules: { "regent/no-hand-written-qualified-name": "error" },
      },
      {
        // A Thread's state (#686): the row module and the fleet scope module state the predicates.
        files: ["src/**"],
        excludeFiles: ["src/threads/row.ts", "src/fleet/scope.ts"],
        rules: { "regent/no-hand-written-thread-state": "error" },
      },
      {
        files: ["src/HostProcess.ts"],
        rules: { "regent/no-global-process-runtime": "off" },
      },
    ],
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: false,
      typeCheck: false,
    },
  },
});
