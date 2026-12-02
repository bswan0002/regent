/**
 * Verbs (#246): what a speaker does, as the sequence of Daemon calls it takes, written once over
 * the typed client (`DaemonClient.ts`). A `Verbs` is built once per speaker (Ben's shell, an
 * agent's shell, an Adapter's Thread, or a Hook) and attaches that speaker's credentials to every
 * call, so no verb takes a sender. Each verb returns a structured outcome or a typed error, and
 * its callers (the CLI, the agent tools, the tests) word them: the CLI addresses "you", agent text
 * says "the human". The Daemon's operations are unchanged; a verb only composes them.
 *
 * Prior art, t3code at commit 73c1866: its `t3 thread` CLI signs in as an MCP client and calls the
 * agents' own tools (`apps/server/src/cli/thread.ts:211-245`), so each verb's sequence lives once,
 * on the server, in `OrchestratorMcpService` (`apps/server/src/mcp/OrchestratorMcpService.ts:182`),
 * which takes the caller's scope on every call. Deviation: regent keeps the Daemon's operations as
 * they are, so an older client still works against a newer Daemon, and composes them on the client
 * side; the speaker is bound when the module is built, not passed per call.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AgentCredentials } from "../adapters/agentIdentity.ts";
import { type AnswerResult, QuestionAnswer, RequestGet } from "../requests/operations.ts";
import type { CallError, DaemonClient } from "./DaemonClient.ts";

/** Who a `Verbs` speaks for. */
export type Speaker =
  | { readonly kind: "ben" }
  /** A Hook's run: its credential travels in the connection's `hello` (ADR-0015). */
  | { readonly kind: "hook"; readonly credential: string }
  /**
   * A Thread's agent. An Adapter learns its Harness session after it starts and keeps it as the
   * Harness switches sessions, so the credentials are read at each verb; undefined until then.
   */
  | { readonly kind: "agent"; readonly credentials: () => AgentCredentials | undefined };

/** An agent speaker whose Adapter does not know its Harness session yet. */
class SessionUnknown extends Schema.TaggedError<SessionUnknown>()("SessionUnknown", {}) {
  override get message(): string {
    return "The Adapter does not know its Harness session yet.";
  }
}

/** This speaker may not use this verb, as a Hook may not answer a Question. */
export class WrongSpeaker extends Schema.TaggedError<WrongSpeaker>()("WrongSpeaker", {
  verb: Schema.String,
  speaker: Schema.Literals(["ben", "hook", "agent"]),
}) {
  override get message(): string {
    return `A ${this.speaker} cannot ${this.verb}.`;
  }
}

/** The reference names something the speaker can see, but not a Question. */
export class NoSuchQuestion extends Schema.TaggedError<NoSuchQuestion>()("NoSuchQuestion", {
  reference: Schema.String,
}) {
  override get message(): string {
    return `${this.reference} is not a Question.`;
  }
}

export interface AnswerInput {
  /** The Question's id, as `regent requests` or `regent attention` shows it. */
  readonly questionId: string;
  readonly answer: string;
  /** Stable across retries of the same answer. Defaults to a fresh id. */
  readonly commandId?: string;
}

/** A reference the Daemon finds no Request for, or may not show this speaker, is its rejection. */
export type AnswerError = WrongSpeaker | SessionUnknown | NoSuchQuestion | CallError;

export interface Verbs<E, R> {
  /** Answers a Question; the first answer, the Parent's or Ben's, wins. */
  readonly answer: (input: AnswerInput) => Effect.Effect<AnswerResult, AnswerError | E, R>;
}

/**
 * `daemon` is how a verb reaches the Daemon: once per verb, so the CLI connects (or starts the
 * Daemon) only after the speaker is allowed, and an Adapter reconnects after a lost connection.
 */
export const make = <E = never, R = never>(
  speaker: Speaker,
  daemon: Effect.Effect<DaemonClient, E, R>,
): Verbs<E, R> => {
  /** The `from` an agent adds to a payload; Ben and a Hook add none. */
  const sender = Effect.suspend(() => {
    if (speaker.kind !== "agent") return Effect.succeed({});
    const from = speaker.credentials();
    return from === undefined ? Effect.fail(new SessionUnknown()) : Effect.succeed({ from });
  });

  const answer = Effect.fn("Verbs.answer")(function* (input: AnswerInput) {
    // A Hook never answers (ADR-0015).
    if (speaker.kind === "hook") {
      return yield* new WrongSpeaker({ verb: "answer a Question", speaker: speaker.kind });
    }
    const from = yield* sender;
    const client = yield* daemon;
    const question = yield* client.query(RequestGet, { requestId: input.questionId, ...from });
    if ("requests" in question || question.kind !== "question" || question.requesterId === null) {
      return yield* new NoSuchQuestion({ reference: input.questionId });
    }
    // Addressed to the Thread that asked, so two answers take its lock one after the other.
    return yield* client.dispatch(
      QuestionAnswer,
      { questionId: input.questionId, answer: input.answer, ...from },
      {
        threadId: question.requesterId,
        ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      },
    );
  });

  return { answer };
};
