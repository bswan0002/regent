#!/bin/sh
# A layout: float the Thread's TUI over the origin's tab, minimized, so it waits
# beside you until you open it.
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
local layer = rex.call("session.new_layer", {
  session_id = rex.session_id, window_id = window,
  bounds = {0.5, 0.05, 0.48, 0.9}, focus = false,
  layout = { block = {
    flavor = "com.superlogical.terminal.shell", label = r.thread.name,
    options = { command = r.command, cwd = r.cwd }
  }}
}).layer_id
-- Rex creates a layer open, so it shows for a moment before it minimizes.
rex.call("session.set_layer_state", { session_id = rex.session_id, layer_id = layer, state = "minimized" })
' >/dev/null
