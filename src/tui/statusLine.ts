/**
 * The TUI's status line section (spec `docs/research/tui-redesign.md`, Status line): the last
 * action's outcome, one line above the footer, shown only while there is one. `◌` muted while the
 * action runs, `✓` when it succeeded, `✗` when it failed.
 */
import { createElement as h, type ReactElement } from "react";
import { type Line, seg, TextLine, wrapLine } from "./line.ts";

export type StatusKind = "busy" | "ok" | "err";

/**
 * An action's status. The app tells statuses apart by identity: an action's outcome replaces the
 * status that action put up, or nothing, never another action's, unless the outcome is a failure.
 */
export interface Status {
  readonly kind: StatusKind;
  readonly text: string;
}

export const busy = (text: string): Status => ({ kind: "busy", text });
export const ok = (text: string): Status => ({ kind: "ok", text });
export const err = (text: string): Status => ({ kind: "err", text });

/** What a key leaves of the status line: a failure stays until the next action replaces it. */
export const afterKey = (status: Status | null): Status | null =>
  status?.kind === "err" ? status : null;

const statusLine = ({ kind, text }: Status): Line => {
  switch (kind) {
    case "busy":
      return [seg(` ◌ ${text}`, "muted")];
    case "ok":
      return [seg(" "), seg("✓", "ok"), seg(` ${text}`)];
    case "err":
      return [seg(" "), seg("✗", "err"), seg(` ${text}`)];
  }
};

/** The screen rows the status line takes at `columns`: a failure's as wrapped, else one or none. */
export const statusRows = (status: Status | null, columns: number): number => {
  if (status === null) return 0;
  return status.kind === "err" ? wrapLine(statusLine(status), columns).length : 1;
};

/**
 * Draws the status line. A failure wraps rather than truncates: it may be the only place its reason
 * shows. Any other status keeps to one line.
 */
export const StatusLine = ({
  status,
  columns,
}: {
  readonly status: Status | null;
  readonly columns: number;
}): ReactElement | null =>
  status === null
    ? null
    : h(TextLine, {
        line: statusLine(status),
        ...(status.kind === "err" ? {} : { width: columns, ellipsis: true }),
      });
