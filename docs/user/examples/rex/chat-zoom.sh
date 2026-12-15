#!/bin/sh
# Example [tui] chat_enter + chat_leave. Only undo a change this visit made.
# The TUI sets REX_BLOCK to the Chat's origin. Outside Rex there is nothing to zoom.
set -eu
[ -n "${REX_BLOCK:-}" ] || exit 0
exec rex do --autostart=false -s "$REX_BLOCK" -b "$REX_BLOCK" --args - -e '
local request = rex.args
local block = rex.block_id
if not request.origin or request.origin.block ~= block then return end
local target = { session_id = rex.session_id, block_id = block }
local window = rex.call("session.describe_block", target).block.window_id
for _, w in ipairs(rex.call("session.view", { session_id = rex.session_id }).windows) do
  if w.window_id == window then
    local zoom = w.zoomed_block_id or w.tiled_zoomed_block_id
    if request.event == "enter" and not zoom then
      target.zoom = true
      rex.call("session.zoom_block", target)
      print(window) -- the leave event gets this as its state
    elseif request.event == "leave" and request.state == window and zoom == block then
      target.zoom = false
      rex.call("session.zoom_block", target)
    end
    return
  end
end
'
