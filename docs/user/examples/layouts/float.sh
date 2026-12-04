#!/bin/sh
# A layout: float the Thread's TUI over the tab you asked from (the origin).
set -eu
request=$(cat)
origin=$(printf '%s' "$request" | jq -er '.origin.block') || {
  echo "No origin: run regent attach in a Rex tab, or pass --rex-block." >&2
  exit 1
}
window=$(rex block inspect -s "$origin" "$origin" --json | jq -r '.block.window_id')
printf '%s' "$request" | jq --arg window "$window" '{
  window_id: $window,
  bounds: [0.1, 0.1, 0.8, 0.8],
  focus: .focus,
  layout: {block: {
    flavor: "com.superlogical.terminal.shell",
    label: .thread.name,
    options: {command: .command, cwd: .cwd}
  }}
}' | rex api call -s "$origin" session.new_layer - >/dev/null
