/** The TUI's header section: one line naming the scope shown. */
import { createElement as h, type ReactElement } from "react";
import { projectHeading, scopeHeading } from "../threads/vocabulary.ts";
import { seg, TextLine } from "./line.ts";

export const HEADER_LINES = 1;

export interface HeaderProps {
  /** The one project shown, or null for every project. */
  readonly project: string | null;
  readonly archived: boolean;
  readonly narrow: boolean;
  readonly columns: number;
}

export const Header = ({ project, archived, narrow, columns }: HeaderProps): ReactElement =>
  h(TextLine, {
    line: [
      seg(
        narrow
          ? `Regent · ${project === null ? "all" : projectHeading(project)}${archived ? " +archived" : ""}`
          : `Regent fleet · ${project === null ? "all projects" : scopeHeading(project)}${archived ? " · archived shown" : ""}`,
      ),
    ],
    width: columns,
    ellipsis: true,
    bold: true,
  });
