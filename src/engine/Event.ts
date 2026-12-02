/**
 * An event a module records: its name and payload Schema, declared beside the module that owns
 * it (the one that projects it, else the one that emits it), as operations are (ADR-0008, #99
 * amendment). Nothing is decoded at run time: an event is projected in the transaction that wrote
 * it, and stored events are never replayed. The engine still dispatches by name.
 *
 * t3code declares one union of every event in its contracts package (`OrchestrationV2DomainEvent`,
 * commit 73c1866). regent declares each event beside its owner, because its modules are composed.
 */
import type { NewEvent, StoredEvent } from "./Module.ts";
import type { Wire } from "./Operation.ts";

// `any`: a definition of any payload, as `Operation.ts` takes any result.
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
 * The event to record, its payload checked against the definition where it is built. It is the
 * only way to build a `NewEvent`, as t3code's event store appends only members of its union.
 */
export const newEvent = <D extends EventDefinition>(
  definition: D,
  payload: EventPayload<D>,
): NewEvent => ({ type: definition.name, payload }) as NewEvent;

/**
 * Whether a committed event is the definition's, typing its payload if so. Every emitter builds
 * it from the definition (`newEvent`), so the name stands for the payload's shape.
 */
export const isEvent = <D extends EventDefinition>(
  definition: D,
  event: StoredEvent,
): event is StoredEvent<EventPayload<D>> => event.type === definition.name;
