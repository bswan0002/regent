import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, it } from "vite-plus/test";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

/** For the rules that check only test files. */
export const TEST_FILE = "fixture.test.ts";

export const ruleTester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});
