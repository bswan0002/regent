#!/bin/sh
# Variant B of docs/user/examples/rex/chat-zoom.sh: one jq extraction per payload, one rex CLI call per step.
set -eu
[ -n "${REX_BLOCK:-}" ] || exit 0
eval "$(jq -r '@sh "origin=\(.origin.block // "") event=\(.event) state=\(.state // "")"')"
[ "$origin" = "$REX_BLOCK" ] || exit 0
window=$(rex --autostart=false block inspect "$REX_BLOCK" --json | jq -r .block.window_id)
zoom=$(rex --autostart=false session inspect "$REX_BLOCK" --json |
  jq -r --arg w "$window" '.windows[] | select(.window_id == $w) | .zoomed_block_id // .tiled_zoomed_block_id // empty')
if [ "$event" = enter ] && [ -z "$zoom" ]; then
  rex --autostart=false zoom "$REX_BLOCK" --on >/dev/null
  printf '%s\n' "$window"
elif [ "$event" = leave ] && [ "$state" = "$window" ] && [ "$zoom" = "$REX_BLOCK" ]; then
  rex --autostart=false zoom "$REX_BLOCK" --off >/dev/null
fi
