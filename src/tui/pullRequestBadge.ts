/**
 * A pull request's badge in the Fleet (#792): its state's glyph, then `#N`, linked with OSC 8 to the
 * pull request so Rex opens it on Cmd-click. Only `#N` is linked, and only to a checked github.com
 * pull request URL.
 *
 * The glyphs are Nerd Font's GitHub Octicons, as pi's style extension draws its pull request
 * (`~/Dev/pi-package/extensions/style/index.ts`, `getPrIcon`); `--ascii` draws a letter instead,
 * for a terminal without a Nerd Font.
 */
import { isPullRequestUrl, type PullRequestView } from "../pullRequests/pullRequests.ts";
import type { PullRequestState } from "../pullRequests/pullRequests.ts";
import { type Line, seg } from "./line.ts";
import type { Role } from "./theme.ts";

export type GlyphStyle = "nerd" | "ascii";

export const PR_GLYPHS: Readonly<Record<GlyphStyle, Readonly<Record<PullRequestState, string>>>> = {
  nerd: { open: "", draft: "", merged: "", closed: "" },
  ascii: { open: "O", draft: "D", merged: "M", closed: "C" },
};

export const PR_ROLES: Readonly<Record<PullRequestState, Role>> = {
  open: "prOpen",
  draft: "prDraft",
  merged: "prMerged",
  closed: "prClosed",
};

/** `text`, linked to the pull request when its URL is a checked github.com one. */
export const linkedSeg = (text: string, pull: PullRequestView, role: Role) => {
  const part = seg(text, role);
  return isPullRequestUrl(pull.url) ? { ...part, link: pull.url } : part;
};

/** `#N`, linked to the pull request. */
export const numberSeg = (pull: PullRequestView, role: Role) =>
  linkedSeg(`#${pull.number}`, pull, role);

/** One pull request's badge: `<glyph> #N`, in its state's role, or `faint` on a faded row. */
export const pullRequestBadge = (
  pull: PullRequestView,
  glyphs: GlyphStyle = "nerd",
  faded = false,
): Line => {
  const role = faded ? "faint" : PR_ROLES[pull.state];
  return [seg(PR_GLYPHS[glyphs][pull.state], role), seg(" "), numberSeg(pull, role)];
};
