/**
 * regent's oxlint JS plugin: the Effect and test rules of t3code's `oxlint-plugin-t3code`
 * (commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md. `utils.ts` and every rule in `rules/` but
 * regent's own `no-ben-in-copy`, `sender-through-verbs`, `attach-table-in-attach-area`,
 * `no-hand-written-qualified-name`, `no-hand-written-thread-state`, `steer-fact-in-inbox` and
 * `delivery-event-in-transitions` are copied verbatim. The rules' tests keep t3code's cases but
 * not its harness (see below).
 *
 * Deviations from t3code, each with its reason:
 * - The plugin is named `regent`, so its rules are `regent/<rule>`. The ticket (#23) asks for a
 *   regent plugin, and a `t3code/` prefix would suggest the rules come from a t3code package.
 * - It is a folder in the one regent package, not a workspace package with its own package.json,
 *   tsconfig.json, and `test` script. Its dependency (`@oxlint/plugins`) is a root devDependency,
 *   the root `tsconfig.json` typechecks it, and the root `vp test` config runs its tests.
 * - It adds seven rules of its own: `no-ben-in-copy` (#140), copy never names Ben;
 *   `sender-through-verbs` (#641), only Verbs attaches an agent's credentials;
 *   `attach-table-in-attach-area` (#610), only the attach area reads the attach row;
 *   `no-hand-written-qualified-name` (#619), text names a Thread through the label;
 *   `no-hand-written-thread-state` (#690), a Thread's state is asked of its predicates;
 *   `steer-fact-in-inbox` (#632), only the inbox reads the harness fact behind the
 *   one-while-idle rule; and `delivery-event-in-transitions` (#696), only the transition
 *   table's module builds a delivery event.
 * - Rule tests run in-process through oxlint's `RuleTester` (`test/ruleTester.ts`, #297). t3code's
 *   `test/utils.ts` spawns oxlint once per case: here that was about 65 s of CI time, and it checked
 *   only the exit code and a regex over oxlint's text output. RuleTester checks each case's error
 *   count and messages, and locations where a case gives them, with no other rules enabled. Every
 *   case is converted one for one, though `no-em-dash-copy`'s fixture path is now a regent one. `index.test.ts` is the one test that spawns oxlint, to check that the plugin loads and
 *   registers every rule under `regent/`.
 * - It ports 13 of t3code's 37 rules. The rest are left out. Most check code regent lacks:
 *   - React: `no-hookless-use-function`, `no-manual-memo`, `no-unreasoned-state-sync`,
 *     `require-disposable-render`.
 *   - Web app, browser tests, and DOM: `max-settings-description-length`,
 *     `no-dom-test-environment`, `no-frame-waits-in-browser-tests`, `no-native-title-tooltip`,
 *     `no-outset-state-indicators`, `no-raw-resize-observer`, `no-sparkles-icon`,
 *     `no-unscoped-has`, `no-untranslated-copy`, `require-centered-scroll-gutter`.
 *   - Mobile: `no-ambiguous-detail-navigation`, `no-hermes-unsupported-apis`,
 *     `no-mobile-pull-request-glyph-literals`, `no-mobile-uniwind-theme-escape-hatches`,
 *     `require-registered-list-scroll`.
 *   - t3code's own packages and services: `no-layout-command-approval-writes`,
 *     `no-raw-mcp-registration`, `no-rpc-permission-bypass`.
 *   - Also left out: `no-low-value-comments`. Its 4-line limit on a comment rejects
 *     the file headers in which AGENTS.md's Prior art rule has regent record what it copied and
 *     how it deviates.
 */
import { definePlugin } from "@oxlint/plugins";

import attachTableInAttachArea from "./rules/attach-table-in-attach-area.ts";
import deliveryEventInTransitions from "./rules/delivery-event-in-transitions.ts";
import namespaceNodeImports from "./rules/namespace-node-imports.ts";
import noBenInCopy from "./rules/no-ben-in-copy.ts";
import noEmDashCopy from "./rules/no-em-dash-copy.ts";
import noGlobalProcessRuntime from "./rules/no-global-process-runtime.ts";
import noHandWrittenQualifiedName from "./rules/no-hand-written-qualified-name.ts";
import noHandWrittenThreadState from "./rules/no-hand-written-thread-state.ts";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.ts";
import noManualEffectRuntimeInTests from "./rules/no-manual-effect-runtime-in-tests.ts";
import noPollingLoopInTests from "./rules/no-polling-loop-in-tests.ts";
import noRealTimeWaitInTests from "./rules/no-real-time-wait-in-tests.ts";
import noTestInLoop from "./rules/no-test-in-loop.ts";
import noTestTimeoutOrUnreasonedSkip from "./rules/no-test-timeout-or-unreasoned-skip.ts";
import noWallClockInTests from "./rules/no-wall-clock-in-tests.ts";
import preferCatchTags from "./rules/prefer-catch-tags.ts";
import preferEffectFn from "./rules/prefer-effect-fn.ts";
import requireSuppressionReason from "./rules/require-suppression-reason.ts";
import senderThroughVerbs from "./rules/sender-through-verbs.ts";
import steerFactInInbox from "./rules/steer-fact-in-inbox.ts";

export default definePlugin({
  meta: {
    name: "regent",
  },
  rules: {
    "attach-table-in-attach-area": attachTableInAttachArea,
    "delivery-event-in-transitions": deliveryEventInTransitions,
    "namespace-node-imports": namespaceNodeImports,
    "no-ben-in-copy": noBenInCopy,
    "no-em-dash-copy": noEmDashCopy,
    "no-global-process-runtime": noGlobalProcessRuntime,
    "no-hand-written-qualified-name": noHandWrittenQualifiedName,
    "no-hand-written-thread-state": noHandWrittenThreadState,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-real-time-wait-in-tests": noRealTimeWaitInTests,
    "no-test-in-loop": noTestInLoop,
    "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
    "no-wall-clock-in-tests": noWallClockInTests,
    "prefer-catch-tags": preferCatchTags,
    "prefer-effect-fn": preferEffectFn,
    "require-suppression-reason": requireSuppressionReason,
    "sender-through-verbs": senderThroughVerbs,
    "steer-fact-in-inbox": steerFactInInbox,
  },
});
