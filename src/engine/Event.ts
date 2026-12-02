/**
 * An event a module records: its name and payload Schema, declared once beside the module that
 * owns it, as an operation is (ADR-0008, #99 amendment). The owner is the module that projects
 * it, or, for an event nothing projects, the one that emits it. Emitters build the event from
 * the definition, and projectors, reactions, and Peek read it through the definition, so a
 * payload change fails to compile wherever it is not followed.
 *
 * Nothing is decoded at run time: an event is projected in the transaction that wrote it, and
 * stored events are never replayed. The engine still dispatches by name.
 *
 * Deviation from t3code: its contracts package declares one union of every event
 * (`OrchestrationV2DomainEvent` in `packages/contracts/src/orchestrationV2.ts`, commit 73c1866).
 * regent declares each event beside its owner, because its modules are composed.
 */
import type { NewEvent, StoredEvent } from "./Module.ts";
import type { Wire } from "./Operation.ts";

export interface EventDefinition<Name extends string = string, Payload = any> {
  readonly kind: "event";
  readonly name: Name;
  /** Its decoded and encoded forms are one type: the engine stores the payload as given. */
  readonly payload: Wire<Payload>;
}

export type EventPayload<D extends EventDefinition> = D["payload"]["Type"];

export const eventDefinition = <const Name extends string, Payload>(
  name: Name,
  spec: { readonly payload: Wire<Payload> },
): EventDefinition<Name, Payload> => ({ kind: "event", name, payload: spec.payload });

/**
 * The event to record, its payload checked against the definition where it is built. `threadId`:
 * the Thread it is about, when not the command's.
 */
export const newEvent = <D extends EventDefinition>(
  definition: D,
  payload: EventPayload<D>,
  options: { readonly threadId?: string } = {},
): NewEvent => ({
  type: definition.name,
  payload,
  ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
});

/**
 * Whether a committed event is the definition's, typing its payload if so. Every emitter builds
 * it from the definition (`newEvent`), so the name stands for the payload's shape.
 */
export const isEvent = <D extends EventDefinition>(
  definition: D,
  event: StoredEvent,
): event is StoredEvent<EventPayload<D>> => event.type === definition.name;
