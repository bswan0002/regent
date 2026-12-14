/**
 * The inputs regent gave a running pi, matched to what pi echoes and drops (#900). pi's RPC names
 * no input in either, so the match uses what pi does report: the text or the skill it expanded
 * (`./skill.ts`), which queue it came from, and when pi created the message.
 *
 * pi creates a queued message between the request and its answer, and drains steers before
 * follow-ups, each queue oldest first. When these leave two inputs that could each be the one,
 * neither is named: the delivery stays as it is, and its turn's end or settling resolves it.
 * Deviation: t3code's pi adapter takes the oldest unread steer (`adapter.ts:2367`, commit
 * 73c1866), which a late opening prompt or an identical follow-up makes the wrong one.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type PiReading, readingOf } from "./skill.ts";

export type PiQueue = "steering" | "followUp";

interface Held {
  readonly ref: string;
  readonly deliveryId: string;
  readonly text: string;
  readonly queue: PiQueue;
  readonly writtenAt: number;
  /** When pi answered, once it has. */
  answeredAt?: number;
  /** pi started a run on it, so it is in neither queue. */
  opener?: true;
  /** pi created its message by now: a queued one before it answered, an opener before the next. */
  createdBy?: number;
  /** An echo fitted this input and another, so it may be read already. */
  unsure?: true;
}

export type HeldInput = Readonly<Held>;

export const makePiInputs = () => {
  const held = new Set<Held>();

  return {
    /** Before the write: pi can echo an input before its answer is read. */
    write: (input: Pick<Held, "ref" | "deliveryId" | "text" | "queue">) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((writtenAt) => {
          const entry: Held = { ...input, writtenAt };
          held.add(entry);
          return {
            answered: (disposition: "handled" | "queued" | "started") =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  entry.answeredAt = now;
                  if (disposition === "handled") held.delete(entry);
                  if (disposition === "queued") entry.createdBy = now;
                  if (disposition !== "started") return;
                  for (const earlier of held) {
                    if (earlier.opener === true) earlier.createdBy ??= writtenAt;
                  }
                  entry.opener = true;
                }),
              ),
            /** pi refused it, so it will echo nothing. */
            refused: Effect.sync(() => {
              held.delete(entry);
            }),
          };
        }),
      ),

    /** The input pi took into a run, or undefined when it is none of these, or not certain which. */
    echoed: (
      text: string,
      created: number | undefined,
    ): { readonly input: HeldInput; readonly reading: PiReading } | undefined => {
      const fits = [...held].flatMap((input) => {
        const reading = readingOf(input.text, text);
        if (reading === undefined) return [];
        if (created !== undefined) {
          if (created < input.writtenAt) return [];
          if (input.createdBy !== undefined && created > input.createdBy) return [];
        }
        return [{ input, reading }];
      });
      const take = (fit: (typeof fits)[number]) => {
        held.delete(fit.input);
        return fit;
      };
      if (fits.length === 1) return take(fits[0]!);
      if (fits.length === 0) {
        // It may be one of these, rewritten past recognition, so none is certainly still unread.
        for (const input of held) {
          if (created === undefined || created >= input.writtenAt) input.unsure = true;
        }
        return undefined;
      }
      const [first] = fits;
      const inOrder = fits.every(
        ({ input }) =>
          input.unsure !== true &&
          input.text === first!.input.text &&
          input.queue === first!.input.queue &&
          input.opener === first!.input.opener,
      );
      // One queue, one text: pi drains it oldest first.
      if (inOrder) return take(first!);
      // A run takes its opening prompt before either queue.
      const openers = fits.filter(({ input }) => input.opener === true && input.unsure !== true);
      if (openers.length === 1) return take(openers[0]!);
      for (const { input } of fits) input.unsure = true;
      return undefined;
    },

    /**
     * Opens a clear of pi's queues: `dropped` then names the inputs each list emptied. pi
     * returns the tail of a queue, so of several alike the latest are the ones dropped. An input
     * pi had not answered for may not have been in the queue yet.
     */
    clearing: () => {
      const before = [...held].filter((input) => input.opener !== true);
      const unanswered = new Set(before.filter((input) => input.answeredAt === undefined));
      return (queue: PiQueue, texts: ReadonlyArray<string>): ReadonlyArray<HeldInput> => {
        const left = before.filter((input) => input.queue === queue);
        const dropped: Array<Held> = [];
        const shown = (input: Held) =>
          texts.some((text) => readingOf(input.text, text) !== undefined);
        /** Texts that are none of regent's inputs as it wrote them. */
        const unknown = texts.filter(
          (text) => !left.some((input) => readingOf(input.text, text) !== undefined),
        ).length;
        for (const text of new Set(texts)) {
          const fits = left.filter((input) => readingOf(input.text, text) !== undefined);
          const count = texts.filter((other) => other === text).length;
          const alike = fits.every((input) => input.text === fits[0]!.text);
          const certain =
            fits.length <= count || (alike && !fits.some((input) => unanswered.has(input)));
          const tail = fits.slice(-count);
          // A queue that still held these held every later input too. One that no text shows was
          // rewritten, so a text here can be that one's, unless another text is left for it.
          const later = left.slice(left.indexOf(tail[0]!) + 1);
          const unseen = later.filter((input) => !unanswered.has(input) && !shown(input));
          if (certain && unseen.length <= unknown) dropped.push(...tail);
        }
        for (const input of dropped) held.delete(input);
        return dropped;
      };
    },
  };
};
