/** The TUI's footer section: open attention items, then the binding table's hints when wide. */
import { createElement as h, type ReactElement } from "react";
import { footerBindings, hintText } from "./bindings.ts";
import { seg, TextLine } from "./line.ts";

export interface FooterProps {
  readonly attention: number;
  readonly narrow: boolean;
  readonly columns: number;
}

export const Footer = ({ attention, narrow, columns }: FooterProps): ReactElement =>
  h(TextLine, {
    line: [
      attention > 0
        ? seg(`Attention: ${attention} open`, "warn", true)
        : seg(`Attention: ${attention} open`),
      ...(narrow ? [] : [seg(`  ·  ${hintText(footerBindings("fleet"))}`, "faint")]),
    ],
    width: columns,
    ellipsis: true,
  });
