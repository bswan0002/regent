#!/bin/sh
# A Layout: float the Thread's TUI over the Origin's tab, minimized, so it waits
# beside you until you open it.
set -eu
request=$(cat)
origin=$(printf '%s' "$request" | jq -er '.origin.block') || {
  echo "No Origin: run regent attach in a Rex tab, or pass --rex-block." >&2
  exit 1
}
window=$(rex block inspect -s "$origin" "$origin" --json | jq -r '.block.window_id')
# A layer gets Rex's bare PATH. regent finds your Harness without it, but pass
# this script's PATH, which is regent's, so the agent's commands find your tools.
layer=$(printf '%s' "$request" | jq --arg window "$window" '{
  window_id: $window,
  bounds: [0.5, 0.05, 0.48, 0.9],
  focus: false,
  layout: {block: {
    flavor: "com.superlogical.terminal.shell",
    label: .thread.name,
    options: {command: .command, cwd: .cwd, path_prepend: ($ENV.PATH | split(":"))}
  }}
}' | rex api call -s "$origin" session.new_layer - | jq -r '.layer_id')
# Rex creates a layer open, so it shows for a moment before it minimizes.
jq -n --arg layer "$layer" '{layer_id: $layer, state: "minimized"}' |
  rex api call -s "$origin" session.set_layer_state - >/dev/null
