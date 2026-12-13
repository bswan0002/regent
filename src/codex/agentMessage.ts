import * as Schema from "effect/Schema";

// Codex protocol/src/items/display.rs keeps an unreadable display instruction
// restricted. Check the complete v1 show shape on both the live and stored paths.
const displayable = Schema.is(
  Schema.Struct({
    moderated: Schema.Literal(false),
    display: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          mode: Schema.Literal("show"),
          version: Schema.Literal(1),
          trustedContacts: Schema.Literals(["check", "skip"]),
          annotation: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                kind: Schema.Literal("wellbeingHelpline"),
                subject: Schema.Literals(["answer", "prompt"]),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
);

/** Codex app-server v2 attaches the display decision to the item, never the text delta. */
export const hiddenAgentMessage = (item: unknown): boolean =>
  typeof item === "object" &&
  item !== null &&
  "moderation" in item &&
  item.moderation != null &&
  !displayable(item.moderation);
