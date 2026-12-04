/** The TUI's status line section: what the last action said, and a lost fleet stream. */
import { createElement as h, type ReactElement } from "react";
import { seg, TextLine } from "./line.ts";

/** The last action's message. Wrapped, not clipped: it may be the only place a failure's reason shows. */
export const StatusLine = ({ status }: { readonly status: string }): ReactElement | null =>
  status === "" ? null : h(TextLine, { line: [seg(status)], role: "faint" });

export const Disconnected = ({ reason }: { readonly reason: string | null }): ReactElement | null =>
  reason === null ? null : h(TextLine, { line: [seg(`Disconnected: ${reason}`)], role: "err" });
