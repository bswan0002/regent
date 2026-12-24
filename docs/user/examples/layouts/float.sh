#!/bin/sh
# A layout: float the Thread's TUI over the tab you asked from (the origin).
set -eu
request=$(cat)
origin=$(printf '%s' "$request" | jq -er '.origin.block') || {
  echo "No origin: run regent attach in a Rex tab, or pass --rex-block." >&2
  exit 1
}
# One rex do runs the script below as one Rex client, quicker than a rex call per step.
printf '%s' "$request" | rex do -s "$origin" -b "$origin" --args - -e '
local r = rex.args
local target = { session_id = rex.session_id, block_id = rex.block_id }
local window = rex.call("session.describe_block", target).block.window_id
rex.call("session.new_layer", {
  session_id = rex.session_id, window_id = window,
  bounds = {0.1, 0.1, 0.8, 0.8}, focus = r.focus,
  layout = { block = {
    flavor = "com.superlogical.terminal.shell", label = r.thread.name,
    options = { command = r.command, cwd = r.cwd }
  }}
})
' >/dev/null
