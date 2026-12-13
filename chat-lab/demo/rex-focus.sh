#!/bin/sh
# Example [tui] chat_enter + chat_leave. Only undo a change this visit made.
set -eu
request=$(cat)
block=$(printf '%s' "$request" | jq -r '.origin.block // empty')
[ -n "$block" ] || exit 0
event=$(printf '%s' "$request" | jq -r .event)
saved=$(printf '%s' "$request" | jq -r '.state // empty')
window=$(rex block inspect --autostart=false -s "$block" "$block" --json | jq -er '.block.window_id')
zoom=$(rex session inspect --autostart=false "$block" --json |
  jq -er --arg w "$window" '.windows[] | select(.window_id == $w) | (.zoomed_block_id // .tiled_zoomed_block_id // "none")')
if [ "$event" = enter ] && [ "$zoom" = none ]; then
  rex zoom --autostart=false -s "$block" -b "$block" --on >/dev/null
  printf '%s\n' "$window"
elif [ "$event" = leave ] && [ "$saved" = "$window" ] && [ "$zoom" = "$block" ]; then
  rex zoom --autostart=false -s "$block" -b "$block" --off >/dev/null
fi
