/**
 * The prompt a delivery hands the harness: its Messages, each with a sender envelope naming the
 * sending Thread and its project, or `human` (#1, story 60).
 *
 * Follows t3code's `withMessageSenderNote` (`packages/contracts/src/orchestrationV2.ts:698-728`,
 * commit 73c1866): an agent's Message gets a note before its text saying an agent sent it, not
 * the user, and text that starts with a slash command or a `$skill` mention is left as sent, so
 * the harness still parses it. Deviations:
 * - The note names the sender by Thread name and project, any delivery mode other than `queue`
 *   (#1, "adapters"), and how to answer (`regent_send`), where t3code names the thread id.
 * - Several Messages delivered together (story 76; t3code runs each on its own) are numbered, and
 *   each names its sender, `human` included.
 * - One Message from the user has no note, as t3code leaves text a person typed: it reads as if he
 *   typed it, and its turn counts as the user speaking.
 * - A question (#51) tells the parent how to answer it, and its answer names who answered.
 * - A Request (#48) says who sent it and that the final message is its Reply, so the
 *   responder never answers it with `regent_send`; its ending names the responder and the
 *   Request it answers, with the task's first line, so the requester can tell what came back
 *   even after its own session was cleared. The user's Request gets a note too: it is not their typing.
 * - The endings of one prompt are inlined up to 16 KB in total (#49), as t3code's
 *   `delegatedCompletionWakeDetail` (`Orchestrator.ts:995-1020`) inlines results up to
 *   `DELEGATED_RESULT_INLINE_BYTES`. t3code spends that budget in arrival order and drops a
 *   result that does not fit for a pointer to `task_status`; regent splits it fairly between
 *   the endings (#145), so one long Reply cannot crowd out the rest, and keeps the part of each
 *   that fits, with a pointer to `regent_request`.
 * - The endings of a complete `all` batch (#147) go out together, under one line that names the
 *   batch, says it is complete, and says how many of its endings follow. t3code has no batch.
 * - A quiet notice (#227) is regent's own note about its sender, so it has no sender note.
 * - A Message settling could not account for (#413, ADR-0017) says it may be a repeat, so the
 *   agent checks its own context before it acts on it. t3code never resends a prompt.
 * - A delivery also has a one-line headline for a person (#504), which only the Claude channel
 *   puts first, as Claude Code shows a channel Message by its first line alone. t3code renders
 *   its own UI, so needs none. It goes before a leading slash command too: Claude Code wraps
 *   channel content in `<channel>` and never parses a command in it.
 */

import type { SkillInvocation, SkillSelection } from "./Driver.ts";
import { firstLine } from "../requests/requests.ts";
import { REPLY_HOLD_GUIDANCE } from "../requests/guidance.ts";
import { hookNameOf, isHookSender, UNIDENTIFIED_AGENT } from "../engine/Module.ts";
import { isWaitSender } from "../waits/waits.ts";
import { deliveredBody, selectedSkills, type SkillForm, storedMentions } from "./mentions.ts";
import { isQuiet } from "./operations.ts";
import type { ThreadRow } from "../threads/row.ts";
import { listed, nameSeenFrom, threadLabel } from "../threads/vocabulary.ts";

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
  /** The delivery mode the sender asked for. Named in the envelope unless it is `queue`. */
  readonly requested_mode?: string;
  /** The Request it carries, if any (#48). */
  readonly request_id?: string | null;
  readonly request_part?: "request" | "ending" | null;
  /** 1: it may already have reached the agent (#413). */
  readonly possible_repeat?: number;
  /** What its author selected in `body`, as its row stores it (#900). */
  readonly mentions?: string | null;
}

/** What the envelope of a Request or its ending names. */
export interface EnvelopeRequest {
  readonly request_id: string;
  readonly kind?: "create" | "question";
  readonly task: string;
  readonly state: "open" | "replied" | "failed" | "cancelled";
  /** Who ended it: its responder, regent, or whoever cancelled or answered it. */
  readonly ended_by?: string | null;
  /** A question's: the Request its asker serves, which the question is about (#51). */
  readonly concerns?: { readonly request_id: string; readonly task: string };
  /** The `all` batch it was sent in, and how many Requests that batch has (#147). */
  readonly batch?: { readonly batch_id: string; readonly size: number };
  /**
   * A Request's Reply recipients as its responder reads them, when not only its requester (#771):
   * names in quotes and "the human", possibly none.
   */
  readonly replyTo?: ReadonlyArray<string>;
}

/**
 * One line per complete `all` batch whose endings the prompt carries, in the order they first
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
    return `[regent: Your batch ${batchId} is complete: all ${size} of its Requests have ended. ${follow}]`;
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
      : message.sender === UNIDENTIFIED_AGENT
        ? "an unidentified agent"
        : isHookSender(message.sender)
          ? `the human's hook "${hookNameOf(message.sender)}"`
          : sender === undefined
            ? `Thread ${message.sender}`
            : sender.project === recipientProject
              ? `Thread "${sender.name}"`
              : threadLabel(sender);
  const back =
    message.sender === "human"
      ? "the human"
      : `"${sender === undefined ? message.sender : nameSeenFrom(sender, recipientProject)}"`;
  if (request.kind === "question") return questionNote(message, request, who);
  if (message.request_part === "request") {
    // A Request with no recipients has no Reply to speak of (#830): the role says how to report.
    if (request.replyTo !== undefined && request.replyTo.length === 0) {
      return `[regent: ${who} sent you this Request (${request.request_id}). Do the task.]`;
    }
    const sent =
      request.replyTo === undefined
        ? `is sent back to ${back} as your Reply`
        : `is sent to ${listed(request.replyTo)} as your Reply`;
    return `[regent: ${who} sent you this Request (${request.request_id}). Do the task. When you end your turn with nothing outstanding, your final message ${sent}, so make it your answer; do not send it with regent_send. ${REPLY_HOLD_GUIDANCE} If you can't do the task, call regent_fail with why, instead of replying.]`;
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
 * A question to a parent, or its answer to the child that asked (#51). Follows t3code's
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
    return `[regent: ${who} asks you a question (${id})${about}. If the answer follows from your task, answer it with regent_answer, question_id "${id}". Otherwise ask the human with regent_send to "human", then pass the answer on with regent_answer. Do not invent an answer. Your final message does not answer it.]`;
  }
  const task = firstLine(question.task);
  return question.state === "replied"
    ? `[regent: ${who} answered your question ${id} ("${task}"). The answer follows.]`
    : `[regent: Your question ${id} ("${task}") was ${question.state}.]`;
};

const answerWith = (reply: string | undefined, noAnswer: string | undefined) =>
  reply === undefined
    ? (noAnswer ?? "It is a command, not an agent, and reads no answer.")
    : `Answer it with regent_send to "${reply}".`;

export type SenderLabel = Pick<ThreadRow, "project" | "name"> & {
  /** The recipient itself: a delayed Message it sent itself (#388). */
  readonly self?: boolean;
};

/** regent wrote it: a continuation, a wait's end (#710), or a quiet notice about its sender (#227). */
const fromRegent = (message: EnvelopeMessage) =>
  message.sender === "regent" || isWaitSender(message.sender) || isQuiet(message);

/** A single Message without a Request can reach the native transcript verbatim.
 * Chat uses the same rule to attribute an echo to the actual sender. */
export const barePrompt = (message: EnvelopeMessage) =>
  message.sender === "human" || fromRegent(message) || LEADING_COMMAND.test(message.body);

const describeSender = (
  message: EnvelopeMessage,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
) => {
  // The user's text reads as typed; a continuation from regent, or regent's quiet notice (#227),
  // carries its own note.
  if (message.sender === "human" || fromRegent(message)) return undefined;
  if (isHookSender(message.sender)) {
    const name = hookNameOf(message.sender);
    return { who: `the human's hook "${name}"`, reply: undefined };
  }
  // An agent's shell that could not show which Thread it is (#773).
  if (message.sender === UNIDENTIFIED_AGENT) {
    return {
      who: "an agent Regent could not identify",
      reply: undefined,
      noAnswer: "Its shell could not show which Thread it is, so it reads no answer.",
    };
  }
  const sender = senders.get(message.sender);
  if (sender?.self === true) return { self: true as const };
  const mode =
    message.requested_mode === undefined || message.requested_mode === "queue"
      ? ""
      : ` (delivery mode ${message.requested_mode})`;
  if (sender === undefined) {
    return { who: `Thread ${message.sender}${mode}`, reply: message.sender };
  }
  return {
    who: `${threadLabel(sender)}${mode}`,
    reply: nameSeenFrom(sender, recipientProject),
  };
};

const REPEAT_NOTE =
  "[regent: This Message may be a repeat. Regent sent it before, and the process it went to ended before Regent could tell whether you received it. If you already did, don't act on it twice.]";

const isRepeat = (message: EnvelopeMessage) => message.possible_repeat === 1;

export const formatPrompt = (
  authored: ReadonlyArray<EnvelopeMessage>,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest> = new Map(),
  form: SkillForm = {},
): string => {
  const sent = authored.map((message) => ({
    ...message,
    body: deliveredBody(message.body, storedMentions(message.mentions), form),
  }));
  const prompt = formatMessages(sent, senders, recipientProject, requests);
  if (sent.length !== 1 || !isRepeat(sent[0]!)) return prompt;
  // A leading slash command or skill stays first, so the harness still parses it.
  return LEADING_COMMAND.test(prompt)
    ? `${prompt}\n\n${REPEAT_NOTE}`
    : `${REPEAT_NOTE}\n\n${prompt}`;
};

/**
 * The skills the authors of these Messages selected, and the same prompt with them written as a
 * Driver asks (#904), or undefined when there are none. Unlike `formatSkill`, this fits a harness
 * that takes skills beside the text: any number of them, in any place, with the text whole.
 */
export const formatSkills = (
  sent: ReadonlyArray<EnvelopeMessage>,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest> = new Map(),
): SkillSelection | undefined => {
  const selected = selectedSkills(sent.flatMap(({ mentions }) => storedMentions(mentions)));
  return selected.length === 0
    ? undefined
    : {
        selected,
        write: (form) => formatPrompt(sent, senders, recipientProject, requests, form),
      };
};

/**
 * The same prompt as the skill its Message opens with and that skill's arguments (#900), or
 * undefined when it opens with none. Only a skill its author selected counts, never text that
 * looks like one. Several Messages in one prompt, or several skills in one Message, have no one
 * skill, so the text goes whole and in order, and the Message keeps every mention. The notes
 * follow the arguments, as they follow any leading command.
 */
export const formatSkill = (
  sent: ReadonlyArray<EnvelopeMessage>,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest> = new Map(),
): SkillInvocation | undefined => {
  const [message] = sent;
  if (message === undefined || sent.length !== 1) return undefined;
  const mentions = storedMentions(message.mentions);
  const [first, ...more] = mentions.filter(({ kind }) => kind === "skill");
  if (first === undefined || more.length > 0 || message.body.slice(0, first.start).trim() !== "") {
    return undefined;
  }
  // A path says the harness has several skills of that name, which a name alone can't tell apart.
  if (first.path !== undefined) return undefined;
  const command = `/${first.target}`;
  // The paths among the arguments are rendered here, since the command moves their positions.
  const rest = deliveredBody(
    message.body.slice(first.end),
    mentions
      .filter(({ start }) => start >= first.end)
      .map((mention) => ({
        ...mention,
        start: mention.start - first.end,
        end: mention.end - first.end,
      })),
  );
  const asCommand = { ...message, body: `${command}${rest}`, mentions: null };
  return {
    name: first.target,
    args: formatPrompt([asCommand], senders, recipientProject, requests)
      .slice(command.length)
      .trim(),
  };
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
      // A leading slash command or skill stays first, so the harness still parses it.
      return LEADING_COMMAND.test(message.body)
        ? `${message.body}\n\n${note}`
        : `${note}\n\n${message.body}`;
    }
    if (barePrompt(message)) return message.body;
    const sender = describeSender(message, senders, recipientProject)!;
    if ("self" in sender) {
      return `[regent: You sent yourself this Message earlier, to read now. It is not from the human.]\n\n${message.body}`;
    }
    return `[regent: ${sender.who} sent this Message, not the human. ${answerWith(sender.reply, "noAnswer" in sender ? sender.noAnswer : undefined)}]\n\n${message.body}`;
  }
  return [
    `${messages.length} Messages arrived while you were working. Read them all before you answer.`,
    ...batches,
    ...messages.map((message, index) => {
      const repeat = isRepeat(message)
        ? " (it may be a repeat: Regent sent it before, and the process it went to ended before Regent could tell whether you received it; if you did, don't act on it twice)"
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

/**
 * A delivery's headline (#504): one line for a person, which the Claude channel puts first,
 * because Claude Code shows a channel Message as `← regent: <its first line>`, cut to the width.
 * The notes that follow keep the ids it leaves out.
 */
export const formatHeadline = (
  messages: ReadonlyArray<EnvelopeMessage>,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest> = new Map(),
): string | undefined => {
  const parts = messages.map((message) =>
    headlinePart(message, senders, recipientProject, requests),
  );
  // Only a complete `all` batch's endings name their batch (`batchNotes`), with or without the
  // endings the requester cancelled itself.
  const batches = new Set(
    messages.map((message) =>
      message.request_part === "ending" && message.request_id != null
        ? requests.get(message.request_id)?.batch?.batch_id
        : undefined,
    ),
  );
  if (batches.size === 1 && !batches.has(undefined)) {
    const byVerb = new Map<string, Array<string>>();
    for (const part of parts) byVerb.set(part.verb, [...(byVerb.get(part.verb) ?? []), part.who]);
    return `batch complete: ${[...byVerb].map(([verb, who]) => `${series(who)} ${verb}`).join(", ")}`;
  }
  if (parts.length === 1) return parts[0]!.line;
  return `${messages.length} messages: ${parts.map((part) => `${part.who} ${part.verb}`).join(", ")}`;
};

/** `a`, `a and b`, or `a, b, and c`. */
const series = (names: ReadonlyArray<string>): string =>
  names.length <= 2
    ? names.join(" and ")
    : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)!}`;

interface HeadlinePart {
  /** With `verb`, the Message's entry in a list of several: `touchups replied`. */
  readonly who: string;
  readonly verb: string;
  /** Undefined for one Message the human typed: it reads as typed. */
  readonly line: string | undefined;
}

const headlinePart = (
  message: EnvelopeMessage,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
  requests: ReadonlyMap<string, EnvelopeRequest>,
): HeadlinePart => {
  if (fromRegent(message)) {
    // Its text opens with its own note, which the `regent:` prefix would repeat.
    const note = message.body
      .trim()
      .split("\n")[0]!
      .replace(/^\[regent: /, "")
      .replace(/\]$/, "");
    return { who: "regent", verb: "wrote", line: firstLine(note) };
  }
  const body = firstLine(message.body);
  const saying = (prefix: string) => (body === "" ? prefix : `${prefix}: ${body}`);
  const sender = senders.get(message.sender);
  if (sender?.self === true) {
    return { who: "you", verb: "wrote earlier", line: saying("note to self") };
  }
  const who =
    message.sender === "human"
      ? "human"
      : isHookSender(message.sender)
        ? `hook ${hookNameOf(message.sender)}`
        : message.sender === UNIDENTIFIED_AGENT
          ? "an unidentified agent"
          : sender === undefined
            ? message.sender
            : nameSeenFrom(sender, recipientProject);
  const request = message.request_id == null ? undefined : requests.get(message.request_id);
  if (request !== undefined && message.request_part != null) {
    const task = `"${firstLine(request.task, 60)}"`;
    const question = request.kind === "question";
    if (message.request_part === "request") {
      const verb = question ? "asks" : "sent a Request";
      return { who, verb, line: saying(`${who} ${verb}`) };
    }
    if (request.state === "replied") {
      const verb = question ? "answered" : "replied";
      return { who, verb, line: saying(`${who} ${verb}`) };
    }
    // An ending's sender is the responder, who did not end it unless it failed it itself.
    if (question) {
      return { who: "question", verb: request.state, line: `question ${request.state}: ${task}` };
    }
    if (request.state === "failed" && request.ended_by === message.sender) {
      return { who, verb: "failed", line: saying(`${who} failed ${task}`) };
    }
    const line =
      request.state === "failed"
        ? saying(`request to ${who} failed ${task}`)
        : `request to ${who} ${request.state}: ${task}`;
    return { who: `request to ${who}`, verb: request.state, line };
  }
  return {
    who,
    verb: "wrote",
    line: message.sender === "human" ? undefined : saying(who),
  };
};
