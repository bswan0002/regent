import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "This writes a Thread's qualified name by hand. Call `qualifiedName` from `src/threads/vocabulary.ts`, or `nameSeenFrom` for the name as another project sees it (#612). If this is a key or a path, not a Thread's name, suppress the rule with the reason.";

const expressionName = (node: ESTree.Node): string | undefined =>
  Option.getOrUndefined(
    Option.flatMap(unwrapExpression(node), (expression) =>
      expression.type === "MemberExpression"
        ? getPropertyName(expression.property)
        : getPropertyName(expression),
    ),
  );

const endsIn = (node: ESTree.Node, word: string) =>
  expressionName(node)?.toLowerCase().endsWith(word) === true;

// regent's own (#619, spec #612). Lint runs without types, so the rule knows a project and a name
// by the expressions' own names.
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Refuse a Thread's qualified name written by hand as `${project}/${name}`: call the label.",
    },
  },
  createOnce(context) {
    return {
      TemplateLiteral(node) {
        for (let i = 0; i + 1 < node.expressions.length; i++) {
          const between = node.quasis[i + 1];
          if ((between?.value.cooked ?? between?.value.raw) !== "/") continue;
          const first = node.expressions[i];
          const second = node.expressions[i + 1];
          if (first === undefined || second === undefined) continue;
          if (endsIn(first, "project") && endsIn(second, "name")) {
            context.report({ node: first, message: MESSAGE });
          }
        }
      },
    };
  },
});
