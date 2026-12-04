/**
 * The TUI's footer section: the count of open attention items, then the key hints, read from the
 * binding table (`bindings.ts`). A narrow pane shows the count alone. The footer ticket (#543)
 * fits the hints to the width and adds `? help`.
 */
import { createElement as h } from "react";
import { hintedIn, hintText } from "./bindings.ts";
import { seg, TextLine } from "./line.ts";

export interface FooterProps {
  /** Attention items open in the scope shown. */
  readonly attention: number;
  readonly narrow: boolean;
  readonly columns: number;
}

export const Footer = ({ attention, narrow, columns }: FooterProps) =>
  h(TextLine, {
    line: [
      attention > 0
        ? seg(`Attention: ${attention} open`, "warn", true)
        : seg(`Attention: ${attention} open`),
      ...(narrow ? [] : [seg(`  ·  ${hintText(hintedIn("fleet"))}`, "faint")]),
    ],
    width: columns,
    ellipsis: true,
  });
