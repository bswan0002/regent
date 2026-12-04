/**
 * The prompt a delivery hands the Harness: its Messages, each with a sender envelope naming the
 * sending Thread and its Project, or `human` (#1, story 60).
 *
 * Follows t3code's `withMessageSenderNote` (`packages/contracts/src/orchestrationV2.ts:698-728`,
 * commit 73c1866): an agent's Message gets a note before its text saying an agent sent it, not
 * the user, and text that starts with a slash command or a `$skill` mention is left as sent, so
 * the Harness still parses it. Deviations:
 * - The note names the sender by Thread name and Project, any Delivery mode other than `queue`
 *   (#1, "Adapters"), and how to answer (`regent_send`), where t3code names the thread id.
 * - Several Messages delivered together (story 76; t3code runs each on its own) are numbered, and
 *   each names its sender, `human` included.
 * - One Message from the user has no note, as t3code leaves text a person typed: it reads as if he
 *   typed it, and its turn counts as the user speaking.
 * - A Question (#51) tells the Parent how to answer it, and its answer names who answered.
 * - A Request (#48) says who delegated it and that the final message is its Reply, so the
 *   responder never answers it with `regent_send`; its ending names the responder and the
 *   Request it answers, with the task's first line, so the requester can tell what came back
 *   even after its own session was cleared. The user's Request gets a note too: it is not their typing.
 * - The endings of one prompt are inlined up to 16 KB in total (#49), as t3code's
 *   `delegatedCompletionWakeDetail` (`Orchestrator.ts:995-1020`) inlines results up to
 *   `DELEGATED_RESULT_INLINE_BYTES`. t3code spends that budget in arrival order and drops a
 *   result that does not fit for a pointer to `task_status`; regent splits it fairly between
 *   the endings (#145), so one long Reply cannot crowd out the rest, and keeps the part of each
 *   that fits, with a pointer to `regent_request`.
 * - The endings of a complete `all` Batch (#147) go out together, under one line that names the
 *   Batch, says it is complete, and says how many of its endings follow. t3code has no Batch.
 * - A quiet notice (#227) is regent's own note about its sender, so it has no sender note.
 * - A Message settling could not account for (#413, ADR-0017) says it may be a repeat, so the
 *   agent checks its own context before it acts on it. t3code never resends a prompt.
 */

import { firstLine } from "../requests/requests.ts";
import { hookNameOf, isHookSender } from "../engine/Module.ts";
import { isQuiet } from "./operations.ts";
import { threadLabel } from "../threads/vocabulary.ts";

/** How many bytes of Request endings one prompt inlines (t3code `DELEGATED_RESULT_INLINE_BYTES`). */
const INLINE_ENDING_BYTES = 16_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The longest prefix of `text` within `bytes` UTF-8 bytes, never splitting a character. */
const prefixWithin = (text: string, bytes: number): string =>
  decoder.decode(encoder.encode(text).subarray(0, bytes)).replace(/\uFFFD$/u, "");

/**
 * How many bytes of each ending the prompt inlines, by the ending's place in the prompt: each is
 * first allowed an equal share of the budget, and what a shorter one leaves unused goes to the
 * longer ones (#145).
 */
const allowances = (sizes: ReadonlyMap<number, number>): ReadonlyMap<number, number> => {
  let left = INLINE_ENDING_BYTES;
  const shortestFirst = [...sizes].sort(([, a], [, b]) => a - b);
  return new Map(
    shortestFirst.map(([place, size], rank) => {
      const allowance = Math.min(size, Math.floor(left / (shortestFirst.length - rank)));
      left -= allowance;
      return [place, allowance];
    }),
  );
};

/**
 * The body of each Message as the prompt inlines it: the Request endings share the prompt's
 * inline budget, and the part of one past its allowance is cut, with a pointer to the full text.
 */
const capEndings = (messages: ReadonlyArray<EnvelopeMessage>): ReadonlyArray<EnvelopeMessage> => {
  const sizes = new Map(
    messages.flatMap((message, place) =>
      message.request_part === "ending" && message.request_id != null
        ? [[place, encoder.encode(message.body).length] as const]
        : [],
    ),
  );
  const allowed = allowances(sizes);
  const shared = sizes.size > 1 ? `, shared by the ${sizes.size} in it` : "";
  return messages.map((message, place) => {
    const size = sizes.get(place);
    const allowance = allowed.get(place);
    if (size === undefined || allowance === undefined || size <= allowance) return message;
    const body = `${prefixWithin(message.body, allowance)}\n\n[regent: Truncated: this is ${size} bytes, and one delivery inlines at most ${INLINE_ENDING_BYTES} bytes of Request outcomes${shared}. Read the rest with regent_request with request_id ${message.request_id}.]`;
    return { ...message, body };
  });
};

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

export interface EnvelopeMessage {
  /** `human`, or the sending Thread's id. */
  readonly sender: string;
  readonly body: string;
  /** The Delivery mode the sender asked for. Named in the envelope unless it is `queue`. */
  readonly requested_mode?: string;
  /** The Request it carries, if any (#48). */
  readonly request_id?: string | null;
  readonly request_part?: "request" | "ending" | null;
  /** 1: it may already have reached the agent (#413). */
  readonly possible_repeat?: number;
}

/** What the envelope of a Request or its ending names. */
export interface EnvelopeRequest {
  readonly request_id: string;
  readonly kind?: "delegate" | "question";
  readonly task: string;
  readonly state: "open" | "replied" | "failed" | "cancelled";
  /** Who ended it: its responder, regent, or whoever cancelled or answered it. */
  readonly ended_by?: string | null;
  /** A Question's: the Request its asker serves, which the Question is about (#51). */
  readonly concerns?: { readonly request_id: string; readonly task: string };
  /** The `all` Batch it was sent in, and how many Requests that Batch has (#147). */
  readonly batch?: { readonly batch_id: string; readonly size: number };
}

/**
 * One line per complete `all` Batch whose endings the prompt carries, in the order they first
 * appear. Endings its requester was not told of (its own cancels) are not in the prompt.
 */
const batchNotes = (
  messages: ReadonlyArray<EnvelopeMessage>,
  requests: ReadonlyMap<string, EnvelopeRequest>,
): ReadonlyArray<string> => {
  const carried = new Map<string, { readonly size: number; count: number }>();
  for (const message of messages) {
    if (message.request_part !== "ending" || message.request_id == null) continue;
    const batch = requests.get(message.request_id)?.batch;
    if (batch === undefined) continue;
    const seen = carried.get(batch.batch_id) ?? { size: batch.size, count: 0 };
    seen.count += 1;
    carried.set(batch.batch_id, seen);
  }
  return [...carried].map(([batchId, { size, count }]) => {
    const follow =
      count === size
        ? "Their endings follow."
        : `${count} ending${count === 1 ? " follows" : "s follow"}; you already know how the other ${size - count} ended.`;
    return `[regent: Your Batch ${batchId} is complete: all ${size} of its Requests have ended. ${follow}]`;
  });
};

/** The note for a Request or its ending, or undefined for a plain Message. */
const requestNote = (
  message: EnvelopeMessage,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest>,
): string | undefined => {
  const request = message.request_id == null ? undefined : requests.get(message.request_id);
  if (request === undefined || message.request_part == null) return undefined;
  const sender = senders.get(message.sender);
  const who =
    message.sender === "human"
      ? "the human"
      : sender === undefined
        ? `Thread ${message.sender}`
        : sender.project === recipientProject
          ? `Thread "${sender.name}"`
          : threadLabel(sender);
  const back =
    message.sender === "human"
      ? "the human"
      : `"${sender === undefined ? message.sender : address(sender, recipientProject)}"`;
  if (request.kind === "question") return questionNote(message, request, who);
  if (message.request_part === "request") {
    return `[regent: ${who} delegated this Request (${request.request_id}) to you. Do the task. When you end your turn with nothing outstanding, your final message is sent back to ${back} as your Reply, so make it your answer; do not send it with regent_send. If you can't do the task, call regent_fail with why, instead of replying.]`;
  }
  const task = firstLine(request.task);
  switch (request.state) {
    case "replied":
      return `[regent: ${who} replied to your Request ${request.request_id} ("${task}"). Its Reply follows.]`;
    case "failed":
      return request.ended_by === message.sender
        ? `[regent: ${who} could not do your Request ${request.request_id} ("${task}") and failed it. Why follows.]`
        : `[regent: Your Request ${request.request_id} to ${who} ("${task}") failed. Why, and its last message, follow.]`;
    default:
      return `[regent: Your Request ${request.request_id} to ${who} ("${task}") was ${request.state}.]`;
  }
};

/**
 * A Question to a Parent, or its answer to the Child that asked (#51). Follows t3code's
 * `DelegatedTaskQuestionReactor` wake text: answer when it follows from the task, otherwise ask
 * the user first.
 */
const questionNote = (message: EnvelopeMessage, question: EnvelopeRequest, who: string) => {
  const id = question.request_id;
  if (message.request_part === "request") {
    const about =
      question.concerns === undefined
        ? ""
        : ` while serving Request ${question.concerns.request_id} ("${firstLine(question.concerns.task)}")`;
    return `[regent: ${who} asks you a Question (${id})${about}. If the answer follows from your task, answer it with regent_answer, question_id "${id}". Otherwise ask the human with regent_send to "human", then pass the answer on with regent_answer. Do not invent an answer. Your final message does not answer it.]`;
  }
  const task = firstLine(question.task);
  return question.state === "replied"
    ? `[regent: ${who} answered your Question ${id} ("${task}"). The answer follows.]`
    : `[regent: Your Question ${id} ("${task}") was ${question.state}.]`;
};

const answerWith = (reply: string | undefined) =>
  reply === undefined
    ? "It is a command, not an agent, and reads no answer."
    : `Answer it with regent_send to "${reply}".`;

export interface SenderLabel {
  readonly project: string;
  readonly name: string;
  /** The recipient itself: a delayed Message it sent itself (#388). */
  readonly self?: boolean;
}

/** How the recipient addresses the sender: its name within one Project, else `project/name`. */
const address = (sender: SenderLabel, recipientProject: string) =>
  sender.project === recipientProject ? sender.name : `${sender.project}/${sender.name}`;

/** regent wrote it: a Continuation, or a quiet notice about its sender (#227). */
const fromRegent = (message: EnvelopeMessage) => message.sender === "regent" || isQuiet(message);

const describeSender = (
  message: EnvelopeMessage,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
) => {
  // The user's text reads as typed; a Continuation from regent, or regent's quiet notice (#227),
  // carries its own note.
  if (message.sender === "human" || fromRegent(message)) return undefined;
  if (isHookSender(message.sender)) {
    const name = hookNameOf(message.sender);
    return { who: `the human's Hook "${name}"`, reply: undefined };
  }
  const sender = senders.get(message.sender);
  if (sender?.self === true) return { self: true as const };
  const mode =
    message.requested_mode === undefined || message.requested_mode === "queue"
      ? ""
      : ` (Delivery mode ${message.requested_mode})`;
  if (sender === undefined) {
    return { who: `Thread ${message.sender}${mode}`, reply: message.sender };
  }
  return {
    who: `${threadLabel(sender)}${mode}`,
    reply: address(sender, recipientProject),
  };
};

const REPEAT_NOTE =
  "[regent: This Message may be a repeat. regent sent it before, and the process it went to ended before regent could tell whether you received it. If you already did, don't act on it twice.]";

const isRepeat = (message: EnvelopeMessage) => message.possible_repeat === 1;

export const formatPrompt = (
  sent: ReadonlyArray<EnvelopeMessage>,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest> = new Map(),
): string => {
  const prompt = formatMessages(sent, senders, recipientProject, requests);
  if (sent.length !== 1 || !isRepeat(sent[0]!)) return prompt;
  // A leading slash command or skill stays first, so the Harness still parses it.
  return LEADING_COMMAND.test(prompt)
    ? `${prompt}\n\n${REPEAT_NOTE}`
    : `${REPEAT_NOTE}\n\n${prompt}`;
};

const formatMessages = (
  sent: ReadonlyArray<EnvelopeMessage>,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest> = new Map(),
): string => {
  const messages = capEndings(sent);
  const batches = batchNotes(messages, requests);
  if (messages.length === 1) {
    const [message] = messages as [EnvelopeMessage];
    const requestLine = requestNote(message, senders, recipientProject, requests);
    const note = requestLine === undefined ? undefined : [...batches, requestLine].join("\n");
    if (note !== undefined) {
      // A leading slash command or skill stays first, so the Harness still parses it.
      return LEADING_COMMAND.test(message.body)
        ? `${message.body}\n\n${note}`
        : `${note}\n\n${message.body}`;
    }
    const sender = describeSender(message, senders, recipientProject);
    if (sender === undefined || LEADING_COMMAND.test(message.body)) return message.body;
    if ("self" in sender) {
      return `[regent: You sent yourself this Message earlier, to read now. It is not from the human.]\n\n${message.body}`;
    }
    return `[regent: ${sender.who} sent this Message, not the human. ${answerWith(sender.reply)}]\n\n${message.body}`;
  }
  return [
    `${messages.length} Messages arrived while you were working. Read them all before you answer.`,
    ...batches,
    ...messages.map((message, index) => {
      const repeat = isRepeat(message)
        ? " (it may be a repeat: regent sent it before, and the process it went to ended before regent could tell whether you received it; if you did, don't act on it twice)"
        : "";
      const note = requestNote(message, senders, recipientProject, requests);
      if (note !== undefined) return `[${index + 1}]${repeat} ${note}\n${message.body}`;
      const sender = describeSender(message, senders, recipientProject);
      const from =
        sender === undefined
          ? `From ${fromRegent(message) ? "regent" : "the human"}`
          : "self" in sender
            ? "From yourself, sent earlier to read now"
            : sender.reply === undefined
              ? `From ${sender.who} (not the human; it reads no answer)`
              : `From ${sender.who} (an agent, not the human; answer with regent_send to "${sender.reply}")`;
      return `[${index + 1}] ${from}${repeat}:\n${message.body}`;
    }),
  ].join("\n\n");
};
