import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

/** The events that move a delivery or record its verdict (`src/headless/decisions.ts`). */
const DELIVERY_EVENTS = new Set([
  "DeliverySendRecorded",
  "DeliverySent",
  "DeliveryFailed",
  "DeliveryCancelled",
  "DeliverySettled",
]);

const MESSAGE =
  "This builds a delivery event outside the transition table's module (#691). Name a cause and stage what `src/headless/deliveryTransitions.ts` returns (`moves.move`, `moves.accept`, `moves.settle`), so the table picks the event, its guard and its requeue.";

/** The name a callee or argument ends in: `x` for `x` and for `a.x`. */
const lastName = (node: unknown): string | undefined =>
  Option.getOrUndefined(
    Option.flatMap(unwrapExpression(node), (expression) =>
      expression.type === "MemberExpression" && !expression.computed
        ? getPropertyName(expression.property)
        : getPropertyName(expression),
    ),
  );

/** Whether `node` is `EVENT_OF` or a member of it. */
const isEventOf = (node: unknown): boolean =>
  Option.match(unwrapExpression(node), {
    onNone: () => false,
    onSome: (expression: ESTree.Node) =>
      expression.type === "MemberExpression"
        ? (!expression.computed &&
            Option.getOrUndefined(getPropertyName(expression.property)) === "EVENT_OF") ||
          isEventOf(expression.object)
        : expression.type === "Identifier" && expression.name === "EVENT_OF",
  });

// regent's own (#696, spec #691). Like `steer-fact-in-inbox`, it keeps a rule inside one module,
// which the lint config draws: src/ outside the transition table's module. Reading a delivery
// event (`isEvent`, a projector) builds none. Without types it knows the event by its name.
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "A delivery's move is the transition table's module's: refuse a delivery event built outside it.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (lastName(node.callee) !== "newEvent") return;
        const event = node.arguments[0];
        if (event === undefined) return;
        const name = lastName(event);
        if ((name !== undefined && DELIVERY_EVENTS.has(name)) || isEventOf(event)) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
