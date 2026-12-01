/**
 * The prompt a delivery hands the Harness: its Messages, each with a sender envelope naming the
 * sending Thread and its Project, or `ben` (#1, story 60).
 *
 * Follows t3code's `withMessageSenderNote` (`packages/contracts/src/orchestrationV2.ts:698-728`,
 * commit 73c1866): an agent's Message gets a note before its text saying an agent sent it, not
 * the user, and text that starts with a slash command or a `$skill` mention is left as sent, so
 * the Harness still parses it. Deviations:
 * - The note names the sender by Thread name and Project, any Delivery mode other than `queue`
 *   (#1, "Adapters"), and how to answer (`regent_send`), where t3code names the thread id.
 * - Several Messages delivered together (story 76; t3code has no batching) are numbered, and each
 *   names its sender, `ben` included.
 * - One Message from Ben has no note, as t3code leaves text a person typed: it reads as if he
 *   typed it, and its turn counts as Ben speaking.
 */

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

export interface EnvelopeMessage {
  /** `ben`, or the sending Thread's id. */
  readonly sender: string;
  readonly body: string;
  /** The Delivery mode the sender asked for. Named in the envelope unless it is `queue`. */
  readonly requested_mode?: string;
}

export interface SenderLabel {
  readonly project: string;
  readonly name: string;
}

/** How the recipient addresses the sender: its name within one Project, else `project/name`. */
const address = (sender: SenderLabel, recipientProject: string) =>
  sender.project === recipientProject ? sender.name : `${sender.project}/${sender.name}`;

const describeSender = (
  message: EnvelopeMessage,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
) => {
  // Ben's text reads as typed; a Continuation from regent carries its own note.
  if (message.sender === "ben" || message.sender === "regent") return undefined;
  const sender = senders.get(message.sender);
  const mode =
    message.requested_mode === undefined || message.requested_mode === "queue"
      ? ""
      : ` (Delivery mode ${message.requested_mode})`;
  if (sender === undefined) {
    return { who: `Thread ${message.sender}${mode}`, reply: message.sender };
  }
  return {
    who: `Thread "${sender.name}" in Project "${sender.project}"${mode}`,
    reply: address(sender, recipientProject),
  };
};

export const formatPrompt = (
  messages: ReadonlyArray<EnvelopeMessage>,
  senders: ReadonlyMap<string, SenderLabel>,
  recipientProject: string,
): string => {
  if (messages.length === 1) {
    const [message] = messages as [EnvelopeMessage];
    const sender = describeSender(message, senders, recipientProject);
    if (sender === undefined || LEADING_COMMAND.test(message.body)) return message.body;
    return `[regent: ${sender.who} sent this Message, not Ben. Answer it with regent_send to "${sender.reply}".]\n\n${message.body}`;
  }
  return [
    `${messages.length} Messages arrived while you were working. Read them all before you answer.`,
    ...messages.map((message, index) => {
      const sender = describeSender(message, senders, recipientProject);
      const from =
        sender === undefined
          ? `From ${message.sender === "regent" ? "regent" : "ben"}`
          : `From ${sender.who} (an agent, not Ben; answer with regent_send to "${sender.reply}")`;
      return `[${index + 1}] ${from}:\n${message.body}`;
    }),
  ].join("\n\n");
};
