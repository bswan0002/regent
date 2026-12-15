#!/bin/sh
# A layout: open the Thread's TUI in a split to the right of the origin.
set -eu
request=$(cat)
origin=$(printf '%s' "$request" | jq -er '.origin.block') || {
  echo "No origin: run regent attach in a Rex tab, or pass --rex-block." >&2
  exit 1
}
# One rex do runs the script below as one Rex client, quicker than a rex call per step.
printf '%s' "$request" | rex do -s "$origin" -b "$origin" --args - -e '
local r = rex.args
-- The origin keeps 60% of its space; the TUI gets the right 40%.
rex.call("session.new_split", {
  session_id = rex.session_id, anchor_id = rex.block_id,
  direction = "horizontal", side = "after", ratio = 0.6, focus = r.focus,
  layout = { block = {
    flavor = "com.superlogical.terminal.shell", label = r.thread.name,
    options = { command = r.command, cwd = r.cwd }
  }}
})
' >/dev/null
