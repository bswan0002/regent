/**
 * The TUI's status line section: what the last action said, and a lost fleet stream. The header
 * ticket (#545) gives each state its glyph and its next step.
 */
import { createElement as h } from "react";
import { seg, TextLine } from "./line.ts";

/** The last action's message. Wrapped, not clipped: it may be the only place a failure's reason shows. */
export const StatusLine = ({ status }: { readonly status: string }) =>
  status === "" ? null : h(TextLine, { line: [seg(status)], role: "faint" });

/** Why the fleet stream ended, while it is down. */
export const Disconnected = ({ reason }: { readonly reason: string | null }) =>
  reason === null ? null : h(TextLine, { line: [seg(`Disconnected: ${reason}`)], role: "err" });
