/**
 * The TUI's strip section, under the list from 72 to 119 columns (spec
 * `docs/research/tui-redesign.md`, Detail): a rule, then two or three lines about the selected row
 * (`detail.ts`).
 */
import { createElement as h, Fragment, type ReactElement } from "react";
import { type Line, Rule, TextLine } from "./line.ts";

export const Strip = ({
  lines,
  columns,
}: {
  readonly lines: ReadonlyArray<Line>;
  readonly columns: number;
}): ReactElement =>
  h(
    Fragment,
    {},
    h(Rule, { width: columns }),
    ...lines.map((line, at) => h(TextLine, { key: at, line, width: columns })),
  );
