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
 * - `typecheck` stays `tsc` (TypeScript 7). t3code's packages run `effect-tsgo`; adopting it is
 *   a separate change.
 * - No `resolve.alias`. The `~` alias points into t3code's web app; regent has none.
 * - `test` keeps regent's own settings (`include`, a 30 s `testTimeout` where t3code has 60 s)
 *   and takes only `environment`, `allowOnly`, and `retry` from t3code. Dropped: `hookTimeout`
 *   (60 s; the default suits regent's hooks), `env`, `exclude`, `setupFiles`, `fakeTimers`, and
 *   `projects`. t3code's root test config exists to
 *   split per-package projects, and its setup files and fake-timer list serve its web and git
 *   tests; regent's tests drive time through Effect's TestClock.
 * - `fmt.ignorePatterns` and `lint.ignorePatterns` list only paths regent has, plus the vendored
 *   skills (`.agents/`, `.claude/`, and for fmt `skills-lock.json`), which upstream tools rewrite.
 * - No `fmt.overrides`: t3code's one override formats a devcontainer file regent does not have.
 * - `lint.plugins` drops `react`, and `lint.jsPlugins` drops `oxlint-plugin-t3code` and
 *   `@shadcn/lint`, with every rule and override that names them. Follow-up: the t3code plugin's
 *   Effect rules (`prefer-effect-fn`, `prefer-catch-tags`, `no-manual-effect-runtime-in-tests`,
 *   `no-real-time-wait-in-tests`, `no-wall-clock-in-tests`, `namespace-node-imports`,
 *   `no-global-process-runtime`, `require-suppression-reason`) are worth porting later.
 * - `eslint/no-restricted-imports` replaces t3code's React, mobile, and UI paths with one
 *   regent path: `vitest`, which is not a direct dependency here (see below).
 */
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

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
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    allowOnly: !process.env.CI,
    // Flaky tests are fixed, not retried.
    retry: 0,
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
      // Vendored agent skills, installed and updated by the skills CLI.
      ".agents/**",
      ".claude/**",
      "skills-lock.json",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
    ],
    sortPackageJson: {},
  },
  lint: {
    ignorePatterns: [".agents/**", ".claude/**", "node_modules", "pnpm-lock.yaml", "*.tsbuildinfo"],
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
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
    },
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: false,
      typeCheck: false,
    },
  },
});
