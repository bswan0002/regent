# Attached sessions receive messages through in-harness adapters, not typed keystrokes

An attached session gets messages through an adapter loaded inside the harness: a Claude Code channel (an MCP server) and a pi extension. Rex is used for layout and launching only. The relay spike (`~/Dev/relay/spike`, 2026-11-29) proved both adapters: idle wake on both harnesses, queued delivery to a busy Claude, real mid-turn steering of pi, and Ben's half-typed pi draft surviving an incoming message.

## Considered Options

- **`rex send` keystroke injection into the TUI pane**: rejected. It races with a running turn, collides with dialogs, and corrupts whatever Ben is typing in that pane.
- **`claude -p --resume <sid>` to message a running Claude**: rejected. It starts a second process on the same session, which appends a divergent branch to the transcript instead of delivering a message.

## Consequences

The Claude channel needs a managed-settings allowlist entry (`allowedChannelPlugins`) to start without a confirmation dialog, and the list replaces Anthropic's default allowlist. Because installed plugins start in every Claude session, the channel server must stay inert unless regent launched the session, or it drains messages into a session nobody delivers to.
