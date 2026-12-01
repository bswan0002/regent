# Harness integration notes

Facts gathered 2026-11-29/30 while designing regent, kept for whoever builds the Drivers and Adapters. Decisions that rest on them are in `docs/adr/`. The handoff spike's results are in `handoff-spike-findings.md` (copied from `~/Dev/relay/handoff-spike/FINDINGS.md`); the comparison with t3code is in `t3code-vs-regent.md`.

## Anthropic terms (checked 2026-11-29)

Sources: code.claude.com legal-and-compliance, support.claude.com.

- Claude subscription OAuth is for Claude Code and Anthropic's native apps. Using it inside a third-party harness such as pi violates the terms; enforcement began around April 2026.
- Running the Claude Agent SDK on your own plan for your own work counts as "ordinary, individual usage".
- Max/Ultra plans include monthly API credits ($100/$200) usable with an API key. They expire monthly and stop the API when exhausted.

## Claude Code channels (research preview)

Docs: code.claude.com/docs/en/channels and channels-reference.

- A channel is a stdio MCP server declaring `experimental: { 'claude/channel': {} }` and emitting `notifications/claude/channel` with `content` and `meta`. `meta` is a string map whose keys must be letters, digits, and underscores; hyphenated keys are silently dropped. Claude sees `<channel source="..." ...attrs>content</channel>`. Replies go through ordinary MCP tools the server exposes.
- Listing the server in `.mcp.json` is not enough. The session must start with `--channels plugin:<name>@<marketplace>`; otherwise custom channels need `--dangerously-load-development-channels`, which shows a dialog on every launch.
- Verified: a local managed-settings allowlist works on a personal account. `/Library/Application Support/ClaudeCode/managed-settings.json` holds `channelsEnabled: true` and `allowedChannelPlugins: [{marketplace, plugin}]`. The list replaces Anthropic's default allowlist, so official channels must be added too. regent's plugin needs its own entry.
- Verified: channel messages wake an idle Claude (about 10 s), and messages arriving mid-turn queue to the next turn. Channels cannot steer a running turn.
- Permission relay exists (`claude/channel/permission`): a channel can approve or deny tool calls remotely. Keep it opt-in.
- If a channel stops registering after a protocol upgrade, `MCP_PROTOCOL_NEGOTIATION=legacy` is the documented fallback.
- Installed plugins start in every Claude session, headless ones included. A channel server must stay inert unless regent launched the session.

## pi extensions

Docs ship in pi's install: `@earendil-works/pi-coding-agent/docs/extensions.md`.

- `pi.sendMessage({customType, content, display, details}, {triggerTurn: true, deliverAs})`. `deliverAs: "steer"` lands before the next model call, mid-run; `"followUp"` lands after the run has no more tool calls. `triggerTurn` starts a turn when idle.
- Start background resources in `session_start` and clean up in `session_shutdown`. `agent_settled` marks "pi will not continue on its own".
- pi has no native MCP. t3code gives pi its tools with a generated extension that is itself an MCP client to t3code's HTTP `/mcp`, authenticated per thread with a bearer token, registering each tool as `mcp__t3-code__<name>`.

## Claude Agent SDK

- It spawns the real Claude Code. Launch options that give TUI parity are in `handoff-spike-findings.md` (preset system prompt, `settingSources`, explicit `permissionMode`, `cwd`, installed executable, scrubbed `CLAUDE*` env).
- Permission prompts arrive at the `canUseTool` callback.
- Loads and runs a headless turn on Bun 1.4.5 (checked 2026-11-30). It fails to load on Bun 1.1.7.

## Relay spike (`~/Dev/relay/spike`, 2026-11-29)

Proved attached-mode messaging: a Claude channel plugin `relay@relay-local` and a pi extension sharing a file store, with tools `relay_send` and `relay_agents`. Results: dialog-free Claude launch via the allowlist; idle wake on both harnesses (Claude ~10 s, pi ~5 s); queued delivery to a busy Claude; real mid-turn steer of pi; Ben's half-typed pi draft survived an incoming message; a Claude–pi question and answer round trip in ~18 s.

Gotchas:

- Bun buffers stdin piped from a shell until EOF and fires stdin `close`/`end` spuriously. Test MCP servers with a real MCP client (the spike's `test-client.ts`), and detect shutdown through the transport close plus a parent-pid watchdog.
- Agents asked to "sleep 25" backgrounded it and ended their turn early (Claude's auto mode refuses long foreground sleeps; the Codex conversion backgrounds shells). Test mid-turn behaviour with genuine foreground work.
- Defects to fix when porting: the human sender is not a registered agent, so agents report "ben is offline"; Claude's recorded cwd was the plugin directory (Bun `--cwd`), not the project; `spike-check` touches the log before creating its directory.
