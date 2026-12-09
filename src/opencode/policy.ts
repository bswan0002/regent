/**
 * How a regent permission mode maps to an OpenCode session's permission rules (ADR-0022), and how
 * an OpenCode Thread's model names OpenCode's `provider/model#variant`.
 *
 * Follows t3code's `sessionRules` (`packages/provider-opencode/src/server/v2/adapter.ts:500-545`,
 * commit 73c1866): rules are `{ action, resource, effect }`, the last matching rule wins, `shell`,
 * `edit` and `external_directory` are the actions that matter, and full access is `*` allowed.
 * t3code's `approval-required` is `manual` here, `auto-accept-edits` is `acceptEdits`, and
 * `full-access` is `bypassPermissions`. Deviations:
 * - `auto` lets shell and edits run and asks only outside the workspace: OpenCode has no reviewer
 *   to stand in for Codex's `auto_review`, so this is the nearest that still asks for something.
 * - `plan` denies edits, as t3code's plan interaction mode does, and asks for shell.
 * - `dontAsk` never asks: work inside the workspace runs, and leaving it is denied, which
 *   OpenCode returns to the model. Codex's `dontAsk` (`never` with `workspace-write`) is the same.
 * - regent's own MCP tools (`regent_*`) are always allowed, as t3code allows its own server's.
 */
import type { PermissionMode } from "../threads/vocabulary.ts";

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "ask" | "deny";
}

const rule = (action: string, effect: PermissionRule["effect"]): PermissionRule => ({
  action,
  resource: "*",
  effect,
});

/** OpenCode 2's own subagent tool (t3code's `opencode2_subagent` recording). */
export const OPENCODE_SUBAGENT_TOOL = "subagent";

/** The name of regent's MCP server in OpenCode's config; OpenCode names its tools `regent_<tool>`. */
export const OPENCODE_MCP_SERVER = "regent";

const modeRules = (mode: PermissionMode): ReadonlyArray<PermissionRule> => {
  switch (mode) {
    case "manual":
      return [rule("shell", "ask"), rule("edit", "ask"), rule("external_directory", "ask")];
    case "acceptEdits":
      return [rule("shell", "ask"), rule("edit", "allow"), rule("external_directory", "ask")];
    case "auto":
      return [rule("shell", "allow"), rule("edit", "allow"), rule("external_directory", "ask")];
    case "plan":
      return [rule("shell", "ask"), rule("edit", "deny"), rule("external_directory", "ask")];
    case "dontAsk":
      return [rule("shell", "allow"), rule("edit", "allow"), rule("external_directory", "deny")];
    case "bypassPermissions":
      return [rule("*", "allow")];
  }
};

/** A session's rules for a permission mode, with regent's own tools allowed last. */
export const openCodePermissions = (mode: PermissionMode): ReadonlyArray<PermissionRule> => [
  ...modeRules(mode),
  rule(`${OPENCODE_MCP_SERVER}_*`, "allow"),
];

/** OpenCode's model reference. */
export interface OpenCodeModel {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

/**
 * An OpenCode Thread's model, as OpenCode's own CLI writes it: `provider/model`, with an optional
 * reasoning variant after `#` (`openai/gpt-6-luna#high`). Undefined: OpenCode's server default
 * (#245). A model with no provider is not one OpenCode can run.
 */
export const parseOpenCodeModel = (
  model: string | undefined,
): OpenCodeModel | undefined | { readonly invalid: string } => {
  if (model === undefined) return undefined;
  const hash = model.lastIndexOf("#");
  const name = hash === -1 ? model : model.slice(0, hash);
  const variant = hash === -1 ? undefined : model.slice(hash + 1);
  const slash = name.indexOf("/");
  if (slash <= 0 || slash === name.length - 1 || variant === "") {
    return {
      invalid: `OpenCode names a model provider/model, with an optional #variant (openai/gpt-6-luna#high); got ${JSON.stringify(model)}`,
    };
  }
  return {
    providerID: name.slice(0, slash),
    id: name.slice(slash + 1),
    ...(variant === undefined ? {} : { variant }),
  };
};

/** A model OpenCode reports, as regent records it: the variant only when it is not the default. */
export const formatOpenCodeModel = (model: OpenCodeModel): string =>
  `${model.providerID}/${model.id}${
    model.variant === undefined || model.variant === "default" ? "" : `#${model.variant}`
  }`;
