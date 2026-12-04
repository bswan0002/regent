/**
 * The default layout's cases, as one table that `rexLayout.test.ts` runs against `fakeRex` and
 * `defaultLayout.live.test.ts` against real Rex (#304). Each case says the `rex` calls the fake
 * records and the tabs real Rex ends with, so a case changed for one changes for both, and the
 * live run shows the calls the fake expects do what the case says in real Rex.
 */
export interface DefaultLayoutCase {
  readonly name: string;
  /** The tabs of the project's Rex session, or null when it does not exist yet. */
  readonly project: ReadonlyArray<string> | null;
  /** The origin: the project session's first tab, a tab in another session, or none. */
  readonly origin: "project" | "elsewhere" | null;
  readonly focus: boolean;
  /**
   * The fake's calls, given the `window new` and `new` commands for this request. The fake names
   * the project's session `session:<label>`, its tabs `window:<label>`, and the new tab
   * `window:new`.
   */
  readonly calls: (commands: {
    readonly windowNew: string;
    readonly sessionNew: string;
    readonly firstTab: string;
  }) => ReadonlyArray<string>;
  /** The project session's tabs in real Rex afterwards, and the active one when it matters. */
  readonly tabs: { readonly labels: ReadonlyArray<string>; readonly active?: string };
}

const INSPECT = "block inspect -s block:origin block:origin --json";

export const DEFAULT_LAYOUT_CASES: ReadonlyArray<DefaultLayoutCase> = [
  {
    name: "opens the Thread's tab right after the origin's tab, leaving focus alone",
    project: ["orchestrator", "tests", "logs"],
    origin: "project",
    focus: false,
    calls: ({ windowNew, firstTab }) => [
      INSPECT,
      "ls --json",
      windowNew,
      `window move -s session:alpha-rex window:new --after ${firstTab}`,
    ],
    tabs: { labels: ["orchestrator", "worker", "tests", "logs"], active: "orchestrator" },
  },
  {
    name: "focuses the tab when the request says to",
    project: ["orchestrator", "tests"],
    origin: "project",
    focus: true,
    calls: ({ windowNew, firstTab }) => [
      INSPECT,
      "ls --json",
      windowNew,
      `window move -s session:alpha-rex window:new --after ${firstTab}`,
    ],
    tabs: { labels: ["orchestrator", "worker", "tests"], active: "worker" },
  },
  {
    name: "appends the tab when the origin is in another session",
    project: ["orchestrator", "tests"],
    origin: "elsewhere",
    focus: false,
    calls: ({ windowNew }) => [INSPECT, "ls --json", windowNew],
    tabs: { labels: ["orchestrator", "tests", "worker"] },
  },
  {
    name: "creates the project's session when it is missing",
    project: null,
    origin: null,
    focus: false,
    calls: ({ sessionNew }) => ["ls --json", sessionNew],
    tabs: { labels: ["worker"] },
  },
];
