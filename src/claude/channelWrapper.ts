/**
 * The `delivery_id` of the `<channel source=… delivery_id=…>` wrapper opening a prompt, which
 * Claude Code writes from regent's channel server's meta (`../adapters/claude/channelServer.ts`).
 * Its source is the plugin's server name: `plugin:regent:regent` as Claude Code 2.1.335 writes it,
 * or `regent` for a server configured by that name. The user's prompts carry no regent token; one he
 * pastes can name only a delivery already sent to their own Thread.
 */
export const channelDeliveryId = (prompt: string): string | undefined => {
  const attributes = /^<channel\s([^>]*)>/.exec(prompt.trimStart())?.[1];
  if (attributes === undefined || !/(^|\s)source="(plugin:regent:)?regent"/.test(attributes)) {
    return undefined;
  }
  const value = /(^|\s)delivery_id="([^"]+)"/.exec(attributes)?.[2];
  // An id holds an agent's client_request_id, whose `&` or `"` Claude Code may escape.
  return value?.replace(/&(quot|apos|lt|gt|amp);/g, (_, name: string) => XML_ENTITIES[name]!);
};

const XML_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
};
