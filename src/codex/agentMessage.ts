/** Codex app-server v2 attaches the display decision to the item, never the text delta. */
export const hiddenAgentMessage = (item: unknown): boolean => {
  if (typeof item !== "object" || item === null || !("moderation" in item)) return false;
  const moderation = item.moderation;
  if (typeof moderation !== "object" || moderation === null) return false;
  if ("moderated" in moderation && moderation.moderated === true) return true;
  if (!("display" in moderation) || moderation.display == null) return false;
  const display = moderation.display;
  // Codex protocol/src/items/display.rs treats unreadable instructions as restricted.
  return (
    typeof display !== "object" ||
    !("version" in display) ||
    display.version !== 1 ||
    !("mode" in display) ||
    display.mode !== "show"
  );
};
