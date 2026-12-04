import { defineRule, type ESTree } from "@oxlint/plugins";

/**
 * Prose, not an id: an id like `ben` (the address before #140) or `ben.receive` (an operation's
 * name before #477) has no whitespace.
 */
const NAMES_BEN = /(?=.*\s).*\bben\b/is;

const MESSAGE =
  'Copy never names Ben (#140). Agents read "the human", and send to the address "human"; the human reads "you".';

// regent-specific, not from t3code. Comments and SQL are not copy, so only plain strings and
// untagged template literals are checked.
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow naming Ben in strings that users or agents read.",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string | null | undefined) => {
      if (text != null && NAMES_BEN.test(text)) context.report({ node, message: MESSAGE });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateLiteral(node) {
        if (node.parent?.type === "TaggedTemplateExpression") return;
        check(node, node.quasis.map((quasi) => quasi.value.cooked ?? "").join(""));
      },
    };
  },
});
