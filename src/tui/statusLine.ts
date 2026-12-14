/**
 * The TUI's status line section (spec `docs/research/tui-redesign.md`, Status line): the last
 * action's outcome, one line above the footer, shown only while there is one. `◌` muted while the
 * action runs, `✓` when it succeeded, `✗` when it failed, and `?` for a question the next key
 * answers, such as whether to archive (#782). `≡` says what letting go of a Thread that moves in the
 * tree would do.
 */
import { createElement as h, Fragment, type ReactElement } from "react";
import { breakingWords, clipLine, type Line, seg, TextLine, wrapLine } from "./line.ts";

export type StatusKind = "busy" | "ok" | "err" | "ask" | "move";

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
export const ask = (text: string): Status => ({ kind: "ask", text });
export const moving = (text: string): Status => ({ kind: "move", text });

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
    case "ask":
      return [seg(" "), seg("?", "warn", true), seg(` ${text}`)];
    case "move":
      return [seg(" "), seg("≡", "accent", true), seg(` ${text}`)];
  }
};

/**
 * The status line's rows at `columns`. A failure wraps rather than truncates: it may be the only
 * place its reason shows. The app budgets the list's rows from these same rows.
 */
export const statusLines = (status: Status | null, columns: number): ReadonlyArray<Line> => {
  if (status === null) return [];
  if (status.kind !== "err" && status.kind !== "ask") {
    return [clipLine(statusLine(status), columns, { ellipsis: true })];
  }
  return wrapLine(
    breakingWords(
      statusLine({ ...status, text: status.text.replace(/\s+/g, " ").trim() }),
      Math.max(1, columns),
    ),
    columns,
  );
};

export const StatusLine = ({
  status,
  columns,
}: {
  readonly status: Status | null;
  readonly columns: number;
}): ReactElement =>
  h(
    Fragment,
    {},
    ...statusLines(status, columns).map((line, at) =>
      h(TextLine, { key: at, line, width: columns }),
    ),
  );
