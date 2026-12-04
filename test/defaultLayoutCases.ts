/**
 * The default layout's cases, as one table that `rexLayout.test.ts` runs against `fakeRex` and
 * `defaultLayout.live.test.ts` against real Rex (#304). Each case says the `rex` calls the fake
 * records and the tabs real Rex ends with, so a case changed for one changes for both, and the
 * live run shows the calls the fake expects do what the case says in real Rex. The live run leaves
 * the person's Rex apps alone (#535), and Rex reports no app's tab, so its `session.select` calls are
 * checked against the fake only.
 */
import type { FakeRexClient } from "./fakeRex.ts";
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

/**
 * The fake's Rex clients: an app showing the project's session, one showing another session, an
 * app whose connection is lost, and clients that are no app.
 */
export const FAKE_CLIENTS: ReadonlyArray<FakeRexClient> = [
  {
    client_id: "client:mac",
    info: { kind: "app" },
    session_ids: ["session:alpha-rex"],
    connection_state: "connected",
  },
  { client_id: "client:ipad", info: { kind: "app" }, session_ids: ["session:other"] },
  {
    client_id: "client:lost",
    info: { kind: "app" },
    session_ids: ["session:alpha-rex", "session:other"],
    connection_state: "lost",
  },
  { client_id: "client:cli", info: { kind: "cli" }, session_ids: ["session:alpha-rex"] },
  { client_id: "client:anonymous" },
];

/** The call that has the app `client` show the new tab. */
const select = (client: string) =>
  `-C ${client} do session.select session_id=session:alpha-rex window_id=window:new`;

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
    name: "focuses the tab, and has the app showing the session show it, when the request says to",
    project: ["orchestrator", "tests"],
    origin: "project",
    focus: true,
    calls: ({ windowNew, firstTab }) => [
      INSPECT,
      "ls --json",
      windowNew,
      `window move -s session:alpha-rex window:new --after ${firstTab}`,
      "client ls --json",
      select("client:mac"),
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
    name: "has the app showing the origin's session show the tab, in the project's session",
    project: ["orchestrator", "tests"],
    origin: "elsewhere",
    focus: true,
    calls: ({ windowNew }) => [
      INSPECT,
      "ls --json",
      windowNew,
      "client ls --json",
      select("client:ipad"),
    ],
    tabs: { labels: ["orchestrator", "tests", "worker"], active: "worker" },
  },
  {
    name: "creates the project's session when it is missing",
    project: null,
    origin: null,
    focus: false,
    calls: ({ sessionNew }) => ["ls --json", sessionNew],
    tabs: { labels: ["worker"] },
  },
  {
    name: "has every app show the tab of the session it creates, with no origin to say which",
    project: null,
    origin: null,
    focus: true,
    calls: ({ sessionNew }) => [
      "ls --json",
      sessionNew,
      "client ls --json",
      select("client:mac"),
      select("client:ipad"),
    ],
    tabs: { labels: ["worker"], active: "worker" },
  },
];
