import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName } from "../utils.ts";

/** The harness fact behind "a TUI Regent can't steer takes one delivery, only while idle". */
const FACT = "steersWhileAttached";

const MESSAGE =
  "This reads the harness fact `steersWhileAttached` outside the inbox (#632). Ask the inbox whether the Thread's TUI takes one delivery at a time, and only while idle (`inbox.holdsOneWhileIdle`), or report a cause to `inbox.deliver` and let it decide whether a delivery is due.";

const names = (node: ESTree.Node) => Option.getOrUndefined(getPropertyName(node)) === FACT;

// regent's own (#632, spec #627). Like `attach-table-in-attach-area`, it keeps a read inside one
// boundary, which the lint config draws: src/ outside the inbox. A harness registry entry sets
// the fact and the interface declares it; neither is a read. Without types it knows the fact by
// its name.
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "The one-while-idle rule is the inbox's: refuse a read of the harness fact `steersWhileAttached` outside it.",
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        // `x[steersWhileAttached]` reads a variable's value, not the fact.
        if (node.computed && node.property.type !== "Literal") return;
        if (names(node.property)) context.report({ node, message: MESSAGE });
      },
      Property(node) {
        if (node.parent?.type === "ObjectPattern" && names(node.key)) {
          context.report({ node, message: MESSAGE });
        }
      },
      BinaryExpression(node) {
        if (node.operator === "in" && names(node.left)) context.report({ node, message: MESSAGE });
      },
    };
  },
});
