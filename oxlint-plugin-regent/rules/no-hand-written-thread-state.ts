import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

/** A Thread's archived and settled times, in the row's spelling and the view's. */
const TIMES = new Set(["archived_at", "settled_at", "archivedAt", "settledAt"]);

const EQUALITY = new Set(["==", "===", "!=", "!=="]);

const MESSAGE =
  "This tests a Thread's state by hand. Call `isLive`, `isArchived`, `isSettled` or `isInPlay`: from `src/fleet/scope.ts` for a view, from `src/threads/row.ts` for a row (#686). If this prints a time only when it is present, suppress the rule with the reason.";

/** `null`, `undefined` or `void 0`. */
const isNullish = (node: ESTree.Node): boolean =>
  Option.match(unwrapExpression(node), {
    onNone: () => false,
    onSome: (expression) =>
      (expression.type === "Literal" && expression.value === null && expression.raw === "null") ||
      (expression.type === "Identifier" && expression.name === "undefined") ||
      (expression.type === "UnaryExpression" && expression.operator === "void"),
  });

/** A member named for one of the times, or a variable so named, such as a destructured one. */
const isTime = (node: ESTree.Node): boolean =>
  Option.match(unwrapExpression(node), {
    onNone: () => false,
    onSome: (expression) => {
      if (expression.type === "Identifier") return TIMES.has(expression.name);
      if (expression.type !== "MemberExpression") return false;
      // `x[archivedAt]` reads a variable's value, not the member.
      if (expression.computed && expression.property.type !== "Literal") return false;
      return Option.exists(getPropertyName(expression.property), (name) => TIMES.has(name));
    },
  });

// regent's own (#690, spec #686). A Thread's state is one of four predicates, which the row module
// and the fleet scope module state; the lint config keeps the rule off in those two. Lint runs
// without types, so the rule knows a time by its name.
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Refuse a Thread's archived or settled time compared to null or undefined: call the state predicates.",
    },
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (!EQUALITY.has(node.operator)) return;
        if (
          (isTime(node.left) && isNullish(node.right)) ||
          (isTime(node.right) && isNullish(node.left))
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
