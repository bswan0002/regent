import { ruleTester } from "../test/ruleTester.ts";
import rule from "./delivery-event-in-transitions.ts";

const MESSAGE = /^This builds a delivery event outside the transition table's module \(#691\)\./;

ruleTester.run("delivery-event-in-transitions", rule, {
  valid: [
    {
      name: "allows staging what the module returns",
      code: `
      const moved = yield* moves.move("refused", [deliveryId]);
      yield* stage(moved.events);
      yield* stage(yield* moves.accept(deliveryId));
    `,
    },
    {
      name: "allows reading a delivery event",
      code: `
      if (isEvent(DeliverySent, event)) return event.payload.deliveryId;
      const projectors = [projector(DeliveryCancelled, (event) => event.payload.requeue)];
    `,
    },
    {
      name: "allows scheduling a delivery and other events",
      code: `
      const scheduled = newEvent(DeliveryScheduled, { deliveryId, messageIds, kind });
      const failed = newEvent(MessageFailed, { messageIds, reason });
    `,
    },
  ],
  invalid: [
    {
      name: "reports each delivery event built by hand",
      code: `
      newEvent(DeliverySendRecorded, { deliveryId, messageIds, text, generation });
      newEvent(DeliverySent, { deliveryId, messageIds, done: true });
      newEvent(DeliveryFailed, { deliveryId, messageIds, error });
      newEvent(DeliveryCancelled, { deliveryId, requeue: [] });
      newEvent(DeliverySettled, { deliveryId, messageIds, verdict });
    `,
      errors: [
        { message: MESSAGE },
        { message: MESSAGE },
        { message: MESSAGE },
        { message: MESSAGE },
        { message: MESSAGE },
      ],
    },
    {
      name: "reports one built through a namespace or the table's event map",
      code: `
      Event.newEvent(Decisions.DeliveryCancelled, { deliveryId, requeue });
      newEvent(Transitions.EVENT_OF.done, { deliveryId, messageIds, done: false });
      newEvent(EVENT_OF[to], { deliveryId, messageIds, error });
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }, { message: MESSAGE }],
    },
  ],
});
