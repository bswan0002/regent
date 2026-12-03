import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, it } from "vite-plus/test";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

/** For the rules that check only test files. */
export const TEST_FILE = "fixture.test.ts";

/** A helper module that tests share, which the test-timing rules check as well. */
export const TEST_HELPER_FILE = "test/fixture.ts";

export const ruleTester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});
