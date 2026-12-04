#!/bin/sh
# A layout: open the Thread's TUI in a new tab right after the origin's tab, in
# the origin's own Rex session, whichever session that is.
set -eu
request=$(cat)
get() { printf '%s' "$request" | jq -r "$1"; }
origin=$(printf '%s' "$request" | jq -er '.origin.block') || {
  echo "No origin: run regent attach in a Rex tab, or pass --rex-block." >&2
  exit 1
}
place=$(rex block inspect -s "$origin" "$origin" --json)
session=$(printf '%s' "$place" | jq -r '.session_id')
after=$(printf '%s' "$place" | jq -r '.block.window_id')
eval "set -- $(get '.command | @sh')"
created=$(rex window new -s "$session" "$(get .thread.name)" -c "$(get .cwd)" \
  --focus="$(get .focus)" --json -- "$@")
rex window move -s "$session" "$(printf '%s' "$created" | jq -r '.window_id')" --after "$after"
