/**
 * How a regent permission mode maps to Codex's three settings (ADR-0012), and how a Codex
 * Thread's model names its reasoning effort.
 *
 * Follows t3code's `codexRuntimeModeTurnDefaults`
 * (`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:861-912`, commit 73c1866) for
 * the modes it has: `acceptEdits` is its `auto-accept-edits`, `auto` its `auto`, and
 * `bypassPermissions` its `full-access`. Deviations:
 * - `manual` is `untrusted` with `workspace-write`, not t3code's `approval-required`
 *   (`read-only`). Approving a command never widens the sandbox (Codex spike, `e16b`), so under
 *   `read-only` a Thread in `manual` could never write a file, even with the user's approval.
 * - `plan` and `dontAsk` have no t3code counterpart. `plan` asks on request in a `read-only`
 *   sandbox; `dontAsk` never asks, and Codex returns the failure to the model instead.
 */
import type { PermissionMode } from "../threads/vocabulary.ts";

export type CodexApprovalPolicy =
  | "untrusted"
  | "on-request"
  | "never"
  | {
      readonly granular: {
        readonly sandbox_approval: boolean;
        readonly rules: boolean;
        readonly skill_approval: boolean;
        readonly request_permissions: boolean;
        readonly mcp_elicitations: boolean;
      };
    };

export interface CodexPolicy {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly sandbox: "read-only" | "workspace-write" | "danger-full-access";
  readonly approvalsReviewer: "user" | "auto_review";
}

export const codexPolicy = (mode: PermissionMode): CodexPolicy => {
  switch (mode) {
    case "manual":
      return { approvalPolicy: "untrusted", sandbox: "workspace-write", approvalsReviewer: "user" };
    case "acceptEdits":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        approvalsReviewer: "user",
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        approvalsReviewer: "auto_review",
      };
    case "plan":
      return { approvalPolicy: "on-request", sandbox: "read-only", approvalsReviewer: "user" };
    case "dontAsk":
      return { approvalPolicy: "never", sandbox: "workspace-write", approvalsReviewer: "user" };
    case "bypassPermissions":
      return {
        // `never` would also reject app and browser access prompts before they reach regent.
        approvalPolicy: {
          granular: {
            sandbox_approval: false,
            rules: false,
            skill_approval: false,
            request_permissions: false,
            mcp_elicitations: true,
          },
        },
        sandbox: "danger-full-access",
        approvalsReviewer: "user",
      };
  }
};

/**
 * A Codex Thread's model, with an optional reasoning effort after `@`: `gpt-6-luna@low`.
 * regent has no effort setting of its own, and Codex keeps the model with a thread but not the
 * effort (Codex spike, Q2 #5), so the driver passes both on every start, resume, and turn.
 * Without `@`, Codex's own configured effort applies; without a model, its configured model
 * (#245).
 */
export const parseCodexModel = (
  model: string | undefined,
): { readonly model: string | undefined; readonly effort: string | undefined } => {
  if (model === undefined) return { model, effort: undefined };
  const at = model.lastIndexOf("@");
  if (at <= 0 || at === model.length - 1) return { model, effort: undefined };
  return { model: model.slice(0, at), effort: model.slice(at + 1) };
};
