#!/bin/sh
# A layout: open the Thread's TUI in a new tab right after the origin's tab, in
# the origin's own Rex session, whichever session that is.
set -eu
request=$(cat)
origin=$(printf '%s' "$request" | jq -er '.origin.block') || {
  echo "No origin: run regent attach in a Rex tab, or pass --rex-block." >&2
  exit 1
}
# One rex do runs the script below as one Rex client, quicker than a rex call per step.
printf '%s' "$request" | rex do -s "$origin" -b "$origin" --args - -e '
local r = rex.args
local session = rex.session_id
local after = rex.call("session.describe_block", { session_id = session, block_id = rex.block_id }).block.window_id
local created = rex.call("session.new_window", {
  session_id = session, window_label = r.thread.name, focus = r.focus,
  layout = { block = {
    flavor = "com.superlogical.terminal.shell",
    options = { command = r.command, cwd = r.cwd }
  }}
}).window_id
-- Move the new tab just before the one that follows the origin tab, or to the end.
local windows = rex.call("session.view", { session_id = session }).windows
local before
for i, w in ipairs(windows) do
  if w.window_id == after then
    local next = windows[i + 1]
    if next and next.window_id == created then next = windows[i + 2] end
    before = next and next.window_id
    break
  end
end
rex.call("session.move_window", { session_id = session, window_id = created, before_window_id = before })
' >/dev/null
