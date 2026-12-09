# OpenCode is a fourth Harness, with Headless and Attached sharing one server

OpenCode Threads are supported Headless and Attached, as Codex Threads are (ADR-0012). The Daemon runs one `opencode serve --hostname 127.0.0.1 --port 0` per OpenCode Thread, and drives it over OpenCode 2's HTTP API and its `/api/event` stream. Attach opens `opencode --server <url> --session <id> <workspace>` in a Rex tab as a second client of that same server, and Detach is the TUI exiting. So an OpenCode Thread, like a Codex one, needs no Lease handoff and no process restart. The driver follows t3code's OpenCode v2 provider (`packages/provider-opencode/src/server/`, commit 73c1866) and its recorded `opencode2_*` event fixtures. Its source files name what each part ports. Checked against OpenCode 2.4.6, the minimum `regent doctor` accepts.

- **The Turn ledger** comes from the server's events in both Modes: a turn is an execution, from `session.execution.started` to `succeeded`, `failed`, or `interrupted`. A turn that starts with no regent input waiting, while another client's input waits, is the user's (`byHuman`).
- **Delivery** goes through the session inbox (`POST /api/session/{id}/prompt`). A prompt to an idle session is sent with `delivery: "steer"`, which runs at once. A prompt behind a running turn is sent with `queue`. A steer is sent with `steer`. `session.inbox.delivered` reads an input, and `session.inbox.cancelled` drops it.
- **The Adapter** is a stdio MCP server in the server's config (`mcp.servers.regent`, through `OPENCODE_CONFIG_CONTENT`), which serves regent's agent tools. It shares the stdio server with Codex's (`src/adapters/stdioToolServer.ts`). No push channel is needed.
- **Approvals** are `permission.asked`, answered `once`, `always`, or `reject` with a message. While a TUI is attached, the Daemon leaves Approvals to the user in the TUI, as with Codex. Questions are forms. A headless root Thread's form is cancelled, with a message the model reads, and reported. A child's form is cancelled with the `regent_ask` redirect.
- **Permission modes** map to session permission rules, `{ action, resource, effect }`, where the last matching rule wins. The table is in `src/opencode/policy.ts`. `regent set` applies a new mode or model to the running session at once (`PATCH` permissions, `POST .../model`), with no restart.
- **The model** is `provider/model`, and the Thread's effort (#808) is the model's variant, set with it on the session, so `regent set --effort` applies at once and an attached TUI runs at it too. With an effort and no model, the variant goes on the server's default model. A Thread with no model runs the server's default, and the driver reports the default the server names, then each model a step runs (#245).
- **Settling** (ADR-0017): each regent prompt carries `metadata.regent` with its ref. A settle starts a server of its own, takes regent's input back out of the inbox (unread), and reads the session's user messages for the rest (read).

## Deviations from t3code

- **One server per Thread**, not one shared by every thread. A TUI can only join a server, and the server's env is where the Adapter and the agent's shells learn which Thread they serve.
- **regent names the session** (`ses_` plus OpenCode's own descending id format) before the server starts. So the Adapter's env can name the session (`REGENT_OPENCODE_SESSION`): OpenCode puts no session id in an MCP call.
- **Port 0**, read back from the URL the server prints, in place of a probed free port.
- **Effect's HTTP client and SSE decoder**, in place of the generated `@opencode/client`.
- **Input left unread is taken back at each execution's end.** On 2.4.6, input the execution never read stays in the inbox: after a failed or interrupted execution it waits for the next prompt, and after a completed one OpenCode may run it later as a turn of its own. So the driver cancels regent's input, and the Daemon's inbox resends it. OpenCode answers a cancel of an item it already took with success too, so the driver and the settle step count an input as unread only when the session's user messages lack it.
- **A lost event stream stops the server**, where t3code reconnects and reconciles. The driver reads turns only from the stream, so a process whose stream died is restarted on its next delivery, and an attached TUI loses its server with it. Reconnecting is left for later.
- **`auto`** allows shell and edits and asks only outside the workspace. OpenCode has no reviewer to stand in for Codex's `auto_review`.

## Consequences and gaps

- The TUI's argv carries the server's password, in the URL it joins. It is a per-server random password on a loopback port, so it gives no more than another process of the same user already has.
- A subagent session's tool calls come through the same server and act for the Thread. Its approvals and questions are the Thread's.
- An `opencode` started from an agent's shell inherits `REGENT_OPENCODE_SESSION`, but not regent's MCP server. The driver sets the session's shell `OPENCODE_CONFIG_CONTENT` to the role's config, or `{}`, so a nested OpenCode cannot act for the Thread.
- OpenCode records no transcript regent reads, so OpenCode has no outside-writer warning.

## Considered Options

- **OpenCode in pi**, or the Claude and pi handoff model: rejected for the reasons ADR-0012 gives for Codex. The server already gives delivery, turn events, and a TUI that joins the running process.
- **One `opencode serve` for every OpenCode Thread**, as t3code runs it: rejected. The MCP server and the shells could not tell Threads apart, and a TUI joining it would see every Thread's sessions.
